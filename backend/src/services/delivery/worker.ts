/**
 * services/delivery/worker.ts — The delivery worker: claim → send → record.
 *
 * Pure pieces (unit-tested without a DB or network):
 *   - computeBackoffMs         — bounded exponential backoff.
 *   - decideOutcome            — the send state machine: no error → sent; retryable
 *     below the attempts ceiling → retry-with-backoff; non-retryable or at the ceiling
 *     → dead. Retryability is read from ZaloApiError.isRetryable; a non-Zalo throw
 *     (network/infra, incl. DeliveryTimeoutError) is treated as transient/retryable.
 *   - checkClaimLeaseInvariant — the CRIT-2 config guard (batchSize × sendTimeoutMs +
 *     margin < claim lease, with ≥30% headroom). assertClaimLeaseInvariant() throws at
 *     scheduler startup if violated.
 *   - withDeliveryTimeout      — bounds one row's total delivery time.
 *
 * One impure driver:
 *   - runOutboxDrainOnce — claim a batch (FOR UPDATE SKIP LOCKED, in outbox.ts),
 *     deliver each (bounded by sendTimeoutMs), and persist the outcome via the
 *     claim-FENCED outbox.ts writers. Three dup-send defenses, all keyed on the row's
 *     stable dedup_key: (1) skip-before-send if the sent-ledger already has the key;
 *     (2) the dedup_key is threaded to Zalo as tracking_id AND to the ON CONFLICT
 *     sent-ledger insert; (3) every terminal mark fences on status='claimed'. Honest
 *     guarantee: at-least-once (Zalo-side tracking_id dedup is UNVERIFIED). Newly-dead
 *     rows are dead-lettered in one best-effort email per tick.
 *
 * The single retry stack lives on outbox_messages (F1) — this worker never touches
 * patient_workflow_events. It is registered as a high-frequency setInterval in
 * services/scheduler/scheduler.ts and DELIBERATELY does not write a scheduler_run_log
 * row per tick (≈5760/day would flood the log).
 */

import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { ZaloApiError } from "../../shared/zalo/errors";
import { hasZaloMessageWithDedupKey } from "../../shared/zalo/send";
import {
  claimOutboxBatch,
  markOutboxDead,
  markOutboxRetry,
  markOutboxSent,
  markOutboxSkipped,
  releaseOutboxClaim,
  type DeadLetterRow,
} from "../../shared/db/outbox";
import { readNotificationsState } from "../../shared/db/notifications";
import type { OutboxAggregateType } from "../../shared/schema";
import { sendAlertEmail } from "../healthcheck/notify";
import type { RenderedEmail } from "../healthcheck/render";
import { defaultDeliver, type SendFn } from "./deliver";
import { makeDebugDeliver } from "./debug-deliver";

const SVC = "delivery:worker";

// ── Per-row send timeout + claim-lease invariant (CRIT-2) ──────────────────────

/**
 * Safety buffer (ms) reserved for per-row DB overhead (claim, sent-ledger check, the
 * fenced mark) on top of the worst-case "every row in the batch times out" send time,
 * when checking the claim-lease invariant.
 */
export const CLAIM_LEASE_MARGIN_MS = 30_000;

/** A single row's delivery exceeded config.zalo.sendTimeoutMs. A non-Zalo throw, so
 *  decideOutcome treats it as retryable/transient — the row backs off, is NOT 'sent'.
 *  The underlying fetch may still complete in the background; the sent-ledger skip +
 *  the stable tracking_id make the eventual re-drive safe. */
export class DeliveryTimeoutError extends Error {
  constructor(ms: number) {
    super(`delivery exceeded sendTimeoutMs=${ms}ms`);
    this.name = "DeliveryTimeoutError";
  }
}

/**
 * Bound the total wall-clock of one delivery. On timeout the returned promise rejects
 * with DeliveryTimeoutError; the wrapped promise is left to settle in the background
 * (Promise.race does not cancel it). Exported for unit testing.
 */
export async function withDeliveryTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeliveryTimeoutError(ms)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The computed claim-lease invariant terms — see checkClaimLeaseInvariant. */
export interface ClaimLeaseCheck {
  ok: boolean;
  /** batchSize × sendTimeoutMs — worst case if every claimed row times out in series. */
  worstCaseMs: number;
  /** worstCaseMs + margin — must stay strictly below the lease. */
  requiredMs: number;
  /** claimTtlMinutes × 60000 — how long a claim is honoured before the reaper resets it. */
  leaseMs: number;
  /** (leaseMs − worstCaseMs) / leaseMs — headroom fraction; require ≥ 0.30. */
  headroomRatio: number;
}

/**
 * The claim-lease invariant (CRIT-2): a live worker must ALWAYS finish (or time out)
 * a claimed batch before the reaper could reclaim any of its rows, otherwise a row
 * could be sent by two workers. Requires `batchSize × sendTimeoutMs + margin < lease`
 * AND ≥30% headroom of the lease. Pure — takes the numbers so it is trivially testable
 * against the real config values.
 */
export function checkClaimLeaseInvariant(
  batchSize: number,
  sendTimeoutMs: number,
  claimTtlMinutes: number,
  marginMs: number = CLAIM_LEASE_MARGIN_MS,
): ClaimLeaseCheck {
  const worstCaseMs = batchSize * sendTimeoutMs;
  const requiredMs = worstCaseMs + marginMs;
  const leaseMs = claimTtlMinutes * 60_000;
  const headroomRatio = leaseMs > 0 ? (leaseMs - worstCaseMs) / leaseMs : -1;
  const ok = requiredMs < leaseMs && headroomRatio >= 0.30;
  return { ok, worstCaseMs, requiredMs, leaseMs, headroomRatio };
}

/**
 * Assert the claim-lease invariant against the live config; throw a clear config error
 * if violated. Called at scheduler startup so a bad OUTBOX_BATCH_SIZE / ZALO_SEND_TIMEOUT_MS
 * / OUTBOX_CLAIM_TTL_MINUTES combination fails fast instead of letting the reaper race a
 * live worker.
 */
export function assertClaimLeaseInvariant(): void {
  const { batchSize, claimTtlMinutes } = config.outbox;
  const { sendTimeoutMs } = config.zalo;
  const c = checkClaimLeaseInvariant(batchSize, sendTimeoutMs, claimTtlMinutes);
  if (!c.ok) {
    throw new Error(
      `[config] outbox claim-lease invariant violated: ` +
        `batchSize(${batchSize}) × sendTimeoutMs(${sendTimeoutMs}) + margin(${CLAIM_LEASE_MARGIN_MS}) = ` +
        `${c.requiredMs}ms must be < claimTtlMinutes(${claimTtlMinutes})×60000 = ${c.leaseMs}ms, with ≥30% ` +
        `headroom (got ${(c.headroomRatio * 100).toFixed(1)}%). ` +
        `Lower OUTBOX_BATCH_SIZE / ZALO_SEND_TIMEOUT_MS or raise OUTBOX_CLAIM_TTL_MINUTES.`,
    );
  }
}

/** What the worker should do with a claimed row after one delivery attempt. */
export interface OutboxOutcome {
  next: "sent" | "retry" | "dead";
  /** Attempt count to persist (bumped on a failure, unchanged on success). */
  attempts: number;
  /** When to retry — set only when next === "retry"; null otherwise. */
  nextAttemptAt: Date | null;
  /** Structured error record to persist; null on success. */
  lastError: Record<string, unknown> | null;
}

/**
 * Bounded exponential backoff: min(baseMs * 2^(attempts-1), capMs). Deterministic
 * (no jitter — the pure function stays exactly testable); attempts is the NEW,
 * already-bumped attempt number (1 = first retry).
 */
export function computeBackoffMs(attempts: number, baseMs: number, capMs: number): number {
  const exp = baseMs * Math.pow(2, Math.max(0, attempts - 1));
  return Math.min(exp, capMs);
}

/** Structured, never-flattened error record derived from a ZaloApiError (or any throw). */
function toLastError(err: unknown): Record<string, unknown> {
  if (err instanceof ZaloApiError) {
    return { code: err.code, category: err.category, retryable: err.isRetryable, message: err.message };
  }
  return {
    code: null,
    category: "unknown",
    retryable: true, // a non-Zalo throw is transient/infra — worth a retry
    message: err instanceof Error ? err.message : String(err),
  };
}

/**
 * The send state machine. `err === null` means the deliver succeeded. Retryability
 * comes from ZaloApiError.isRetryable (rate_limit/server/auth); a non-Zalo throw is
 * treated as retryable/transient. A retryable failure below the ceiling backs off;
 * a non-retryable one, or one at the ceiling, dead-letters. `attempts` is the row's
 * CURRENT attempt count (pre-increment).
 */
export function decideOutcome(
  err: unknown | null,
  attempts: number,
  maxAttempts: number,
  nowMs: number,
  baseMs: number,
  capMs: number,
): OutboxOutcome {
  if (err === null) return { next: "sent", attempts, nextAttemptAt: null, lastError: null };

  const retryable = err instanceof ZaloApiError ? err.isRetryable : true;
  const nextAttempts = attempts + 1;
  const lastError = toLastError(err);

  if (retryable && nextAttempts < maxAttempts) {
    return {
      next: "retry",
      attempts: nextAttempts,
      nextAttemptAt: new Date(nowMs + computeBackoffMs(nextAttempts, baseMs, capMs)),
      lastError,
    };
  }
  return { next: "dead", attempts: nextAttempts, nextAttemptAt: null, lastError };
}

// ── Dead-letter alert ─────────────────────────────────────────────────────────

/** Pure render of the dead-letter summary email (one row per newly-dead message). */
function renderDeadLetterEmail(dead: DeadLetterRow[], now: Date): RenderedEmail {
  const n = dead.length;
  const plural = n === 1 ? "" : "s";
  const subject = `[ALERT] Outbox dead-letter — ${n} message${plural} permanently failed`;
  const lines = dead.map((d) => {
    const msg = typeof d.last_error?.["message"] === "string" ? d.last_error["message"] : "no error detail";
    return `  • ${d.dedup_key} (${d.aggregate_type}:${d.aggregate_id}) — ${msg}`;
  });
  const text = [
    `Outbox delivery permanently failed for ${n} message${plural} — ${now.toISOString()}`,
    ``,
    `These will NOT be retried automatically. Investigate (token/billing/template), then`,
    `re-enqueue or resolve at source:`,
    ``,
    ...lines,
  ].join("\n");
  const rows = dead
    .map((d) => {
      const msg = typeof d.last_error?.["message"] === "string" ? d.last_error["message"] : "no error detail";
      return `<li><code>${escapeHtml(d.dedup_key)}</code> (${escapeHtml(d.aggregate_type)}:${escapeHtml(d.aggregate_id)}) — ${escapeHtml(msg)}</li>`;
    })
    .join("");
  const html = [
    `<h2>Outbox dead-letter — ${n} message${plural} permanently failed</h2>`,
    `<p>${escapeHtml(now.toISOString())}</p>`,
    `<p>These will NOT be retried automatically. Investigate (token/billing/template).</p>`,
    `<ul>${rows}</ul>`,
  ].join("");
  return { subject, text, html };
}

function escapeHtml(s: string): string {
  const map: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
  return s.replace(/[&<>"]/g, (ch) => map[ch] ?? ch);
}

/** Best-effort — email the dead-letter summary via the healthcheck SMTP transport. */
export async function sendDeadLetterAlert(dead: DeadLetterRow[]): Promise<void> {
  if (dead.length === 0) return;
  await sendAlertEmail(renderDeadLetterEmail(dead, new Date()));
}

// ── Drain-time notifications gate (RISK-4) ─────────────────────────────────────

/** Tri-state of the notifications master switch, as read once per drain tick. */
export type OutboxGateState = "on" | "off" | "unknown";

/** What the drain-time gate decides for one claimed row. */
export type GateDecision = "send" | "skip" | "defer";

/**
 * Pure drain-time gate decision (RISK-4), unit-tested without a DB. The producer-side
 * gate (workflow handlers skip enqueue when notifications are OFF) leaves a race: a row
 * enqueued while ON, then the clinic mutes before the worker drains it. This re-checks
 * the switch AT DRAIN TIME, selectively by aggregate_type.
 *
 * ONLY `workflow_event` (patient reminders) is gated. `appointment` (booking-confirm)
 * and `admin_notify` are transactional/operational and ALWAYS send. For a workflow_event:
 *   - "on"      → send;
 *   - "off"     → skip  (TERMINAL — the clinic muted, drop the queued backlog row);
 *   - "unknown" → defer (a transient settings-read failure — do NOT send and do NOT
 *                 terminally skip; re-queue for the next tick so a momentary DB blip
 *                 never silently drops a whole reminder backlog).
 */
export function decideGate(aggregateType: OutboxAggregateType, state: OutboxGateState): GateDecision {
  if (aggregateType !== "workflow_event") return "send"; // appointment + admin_notify never gated
  if (state === "on") return "send";
  if (state === "off") return "skip";
  return "defer";
}

// ── Drain ─────────────────────────────────────────────────────────────────────

/**
 * Drain one batch: claim → (sent-ledger skip check) → deliver each (bounded by
 * sendTimeoutMs) → record the outcome with a claim-fenced mark. Returns the per-tick
 * tallies. A row transitions to 'dead' exactly once, so the dead-letter email
 * naturally fires at most once per row; a mass dead-letter batches into one email
 * per tick. The email is best-effort — a failure is logged, never thrown past the
 * worker (mirrors run.ts).
 *
 * Dup-send defense (three layers, all keyed on the row's stable dedup_key):
 *   1. BEFORE sending, skip if the sent-ledger (zalo_messages.dedup_key) already has
 *      this key — a prior attempt delivered + logged but crashed before marking 'sent',
 *      the reaper reset it to 'pending', and we re-claimed it (RISK-3).
 *   2. deliver() threads the dedup_key to Zalo as tracking_id (CRIT-1, provider dedup
 *      UNVERIFIED) and into the ON CONFLICT sent-ledger insert.
 *   3. Every terminal mark is fenced on `status='claimed'` (CRIT-2) so a slow worker
 *      whose claim the reaper already reset cannot overwrite the row.
 *
 * Drain-time notifications gate (RISK-4): the master switch is re-checked ONCE per tick,
 * lazily — only when the batch actually contains a gated `workflow_event` row — and each
 * row is routed by decideGate. OFF terminally marks a workflow_event 'skipped' (no send,
 * stops the muted backlog draining); an unknown state defers it (re-queued, attempts
 * untouched). appointment + admin_notify are never gated.
 */
export async function runOutboxDrainOnce(
  deps: { deliver?: SendFn; batchSize?: number } = {},
): Promise<{ sent: number; retried: number; dead: number; skipped: number; gated: number; deferred: number }> {
  // Default deliver wrapped in debug send-reroute gate (SAFETY): debug build logs-and-skips
  // (or reroutes to override) → cloned-prod DB never msgs real patient. Inert in release
  // (makeDebugDeliver returns inner fn unchanged). Test-injected deliver stays UNWRAPPED —
  // tests target gate directly in delivery/debug-deliver.test.ts.
  const deliver =
    deps.deliver ??
    makeDebugDeliver(defaultDeliver, {
      isDebugBuild: config.app.isDebugBuild,
      sendEnabled: config.debug.zaloSendEnabled,
      override: { zaloId: config.debug.notifyOverrideZaloId, phone: config.debug.notifyOverridePhone },
    });
  const batchSize = deps.batchSize ?? config.outbox.batchSize;
  const { maxAttempts, backoffBaseMs, backoffCapMs } = config.outbox;
  const sendTimeoutMs = config.zalo.sendTimeoutMs;

  const batch = await claimOutboxBatch(batchSize);
  let sent = 0;
  let retried = 0;
  let skipped = 0;
  let gated = 0;
  let deferred = 0;
  const deadRows: DeadLetterRow[] = [];

  // Drain-time gate (RISK-4): read the notifications state ONCE per tick, and only when
  // the batch contains at least one gated workflow_event row — a batch of pure
  // appointment/admin_notify never pays for the settings query. Non-gated rows ignore
  // the state entirely (decideGate returns "send" for them regardless), so the "on"
  // placeholder when no gating is needed is never actually consulted.
  const needsGate = batch.some((m) => m.aggregate_type === "workflow_event");
  const gateState: OutboxGateState = needsGate ? await readNotificationsState() : "on";

  for (const msg of batch) {
    switch (decideGate(msg.aggregate_type, gateState)) {
      case "skip": {
        // Clinic muted while this row sat queued → terminal 'skipped' (no send). Fenced.
        const marked = await markOutboxSkipped(msg.id);
        if (marked) {
          gated += 1;
          logger.info(SVC, "gated — notifications off, workflow_event suppressed at drain", { id: msg.id, dedup_key: msg.dedup_key });
        } else {
          logger.warn(SVC, "claim lost to reaper before gate-skip mark", { id: msg.id, dedup_key: msg.dedup_key });
        }
        continue;
      }
      case "defer": {
        // Settings state unknown (transient DB error) → re-queue WITHOUT bumping attempts.
        const released = await releaseOutboxClaim(msg.id);
        if (released) deferred += 1;
        logger.warn(SVC, "notifications state unknown — deferring workflow_event to next tick", { id: msg.id, dedup_key: msg.dedup_key, released });
        continue;
      }
      case "send":
        break; // fall through to the existing ledger-skip → send → fenced-mark path
    }

    let err: unknown | null = null;
    let alreadySent = false;

    // Layer 1 — sent-ledger skip-before-send. A read failure MUST NOT double-send:
    // treat it as a transient error so the row backs off instead of sending blind.
    try {
      alreadySent = await hasZaloMessageWithDedupKey(msg.dedup_key);
    } catch (e) {
      err = e instanceof Error ? e : new Error(String(e));
    }

    if (err === null && alreadySent) {
      // Already delivered on a prior attempt — no second Zalo send. Mark 'sent' (fenced).
      const ok = await markOutboxSent(msg.id);
      if (ok) {
        skipped += 1;
        logger.info(SVC, "skip send — already in sent-ledger", { id: msg.id, dedup_key: msg.dedup_key });
      } else {
        logger.warn(SVC, "claim lost to reaper before skip-mark", { id: msg.id, dedup_key: msg.dedup_key });
      }
      continue;
    }

    if (err === null) {
      // Layer 2 — bounded send; deliver() carries the dedup_key as tracking_id + ledger key.
      try {
        await withDeliveryTimeout(deliver(msg.payload, msg.dedup_key), sendTimeoutMs);
      } catch (e) {
        err = e;
      }
    }

    const outcome = decideOutcome(err, msg.attempts, maxAttempts, Date.now(), backoffBaseMs, backoffCapMs);
    if (outcome.next === "sent") {
      // Layer 3 — fenced mark; a false return means the reaper reclaimed the row mid-send.
      const ok = await markOutboxSent(msg.id);
      if (ok) sent += 1;
      else logger.warn(SVC, "claim lost to reaper — not counting as sent", { id: msg.id, dedup_key: msg.dedup_key });
    } else if (outcome.next === "retry") {
      // nextAttemptAt is always set for a "retry" outcome.
      const ok = await markOutboxRetry(msg.id, outcome.attempts, outcome.nextAttemptAt ?? new Date(), outcome.lastError);
      if (ok) retried += 1;
      else logger.warn(SVC, "claim lost to reaper — retry not recorded", { id: msg.id, dedup_key: msg.dedup_key });
    } else {
      const dead = await markOutboxDead(msg.id, outcome.attempts, outcome.lastError);
      if (dead) deadRows.push(dead);
      else logger.warn(SVC, "claim lost to reaper — dead not recorded", { id: msg.id, dedup_key: msg.dedup_key });
    }
  }

  if (deadRows.length > 0) {
    try {
      await sendDeadLetterAlert(deadRows);
    } catch (e) {
      logger.error(SVC, "dead-letter alert email failed", { err: String(e), count: deadRows.length });
    }
  }

  return { sent, retried, dead: deadRows.length, skipped, gated, deferred };
}
