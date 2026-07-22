/**
 * services/delivery/worker.ts — The delivery worker: claim → send → record.
 *
 * Two pure pieces (unit-tested without a DB or network):
 *   - computeBackoffMs — bounded exponential backoff.
 *   - decideOutcome    — the send state machine: no error → sent; retryable below
 *     the attempts ceiling → retry-with-backoff; non-retryable or at the ceiling →
 *     dead. Retryability is read from ZaloApiError.isRetryable; a non-Zalo throw
 *     (network/infra) is treated as transient/retryable.
 *
 * One impure driver:
 *   - runOutboxDrainOnce — claim a batch (FOR UPDATE SKIP LOCKED, in outbox.ts),
 *     deliver each, and persist the outcome via the outbox.ts writers. Newly-dead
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
import {
  claimOutboxBatch,
  markOutboxDead,
  markOutboxRetry,
  markOutboxSent,
  type DeadLetterRow,
} from "../../shared/db/outbox";
import { sendAlertEmail } from "../healthcheck/notify";
import type { RenderedEmail } from "../healthcheck/render";
import { defaultDeliver, type SendFn } from "./deliver";

const SVC = "delivery:worker";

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

// ── Drain ─────────────────────────────────────────────────────────────────────

/**
 * Drain one batch: claim → deliver each → record outcome. Returns the per-tick
 * tallies. A row transitions to 'dead' exactly once, so the dead-letter email
 * naturally fires at most once per row; a mass dead-letter batches into one email
 * per tick. The email is best-effort — a failure is logged, never thrown past the
 * worker (mirrors run.ts).
 */
export async function runOutboxDrainOnce(
  deps: { deliver?: SendFn; batchSize?: number } = {},
): Promise<{ sent: number; retried: number; dead: number }> {
  const deliver = deps.deliver ?? defaultDeliver;
  const batchSize = deps.batchSize ?? config.outbox.batchSize;
  const { maxAttempts, backoffBaseMs, backoffCapMs } = config.outbox;

  const batch = await claimOutboxBatch(batchSize);
  let sent = 0;
  let retried = 0;
  const deadRows: DeadLetterRow[] = [];

  for (const msg of batch) {
    let err: unknown | null = null;
    try {
      await deliver(msg.payload);
    } catch (e) {
      err = e;
    }

    const outcome = decideOutcome(err, msg.attempts, maxAttempts, Date.now(), backoffBaseMs, backoffCapMs);
    if (outcome.next === "sent") {
      await markOutboxSent(msg.id);
      sent += 1;
    } else if (outcome.next === "retry") {
      // nextAttemptAt is always set for a "retry" outcome.
      await markOutboxRetry(msg.id, outcome.attempts, outcome.nextAttemptAt ?? new Date(), outcome.lastError);
      retried += 1;
    } else {
      const dead = await markOutboxDead(msg.id, outcome.attempts, outcome.lastError);
      if (dead) deadRows.push(dead);
    }
  }

  if (deadRows.length > 0) {
    try {
      await sendDeadLetterAlert(deadRows);
    } catch (e) {
      logger.error(SVC, "dead-letter alert email failed", { err: String(e), count: deadRows.length });
    }
  }

  return { sent, retried, dead: deadRows.length };
}
