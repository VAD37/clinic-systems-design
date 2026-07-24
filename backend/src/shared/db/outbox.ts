/**
 * shared/db/outbox.ts — the transactional outbox (System 4).
 *
 * outbox_messages is a durable outbound-intent queue. Producers (the 3 workflow
 * handlers + the mini-app booking route) INSERT a row IN THE SAME TRANSACTION as
 * their state change (Invariant 7) — `enqueueOutbox` takes an optional `exec` so the
 * caller can run the INSERT on their own open transaction. The F2 delivery worker
 * claims rows with FOR UPDATE SKIP LOCKED, sends via shared/zalo, and records the
 * outcome. This table is the ONLY retry/backoff/dead-letter machinery in the system
 * (single retry stack) — patient_workflow_events carry none.
 *
 * dedup_key is stable (type:id:stage), never a timestamp, so a re-enqueue is a no-op
 * (ON CONFLICT (dedup_key) DO NOTHING).
 *
 * The table self-creates on scheduler startup (ensureOutboxTable) because prod
 * `make prod-deploy` restarts WITHOUT running db:init — same pattern as
 * services/healthcheck/alert-state.ts `ensureAlertStateTable`. The DDL text here and
 * the canonical block in db/schema.sql section 8c MUST stay identical.
 */

import { v7 as uuidv7 } from "uuid";
import { getPool, query, type Queryable } from "../../db/client";
import { logger } from "../logger";
import type {
  OutboxAggregateType,
  OutboxChannel,
  OutboxEnqueue,
  OutboxMessage,
  OutboxPayload,
  OutboxStatus,
} from "../schema";

/** Stable idempotency key. Deterministic in the tuple — NEVER a timestamp. */
export function buildDedupKey(type: OutboxAggregateType, id: string, stage: string): string {
  return `${type}:${id}:${stage}`;
}

/**
 * Validate untrusted JSON (DB JSONB or a caller-supplied object) into an OutboxPayload.
 * Boundary parse — no `as` on the domain shape, returns null on any malformation.
 */
export function parseOutboxPayload(raw: unknown): OutboxPayload | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (o["kind"] === "template") {
    const r = o["recipient"];
    const params = o["params"];
    if (typeof o["templateId"] !== "string") return null;
    if (typeof r !== "object" || r === null) return null;
    if (typeof params !== "object" || params === null) return null;
    for (const v of Object.values(params as Record<string, unknown>)) {
      if (typeof v !== "string") return null;
    }
    const rec = r as Record<string, unknown>;
    const phone = rec["phone"];
    const zaloId = rec["zaloId"];
    if (phone !== null && phone !== undefined && typeof phone !== "string") return null;
    if (zaloId !== null && zaloId !== undefined && typeof zaloId !== "string") return null;
    return {
      kind: "template",
      recipient: {
        phone: typeof phone === "string" ? phone : null,
        zaloId: typeof zaloId === "string" ? zaloId : null,
      },
      templateId: o["templateId"],
      params: params as Record<string, string>,
    };
  }
  if (o["kind"] === "oa_text") {
    const r = o["recipient"];
    if (typeof o["text"] !== "string") return null;
    if (typeof r !== "object" || r === null) return null;
    const zaloId = (r as Record<string, unknown>)["zaloId"];
    if (typeof zaloId !== "string") return null;
    return { kind: "oa_text", recipient: { zaloId }, text: o["text"] };
  }
  return null;
}

/**
 * Idempotent — create outbox_messages + its indexes if absent. Safe on every boot.
 * MUST stay byte-identical to db/schema.sql section 8c.
 */
export async function ensureOutboxTable(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS outbox_messages (
      id              UUID         PRIMARY KEY,                 -- UUIDv7, generated in app code
      dedup_key       TEXT         UNIQUE NOT NULL,             -- stable idempotency key (NOT a timestamp)
      aggregate_type  TEXT         NOT NULL,                    -- 'workflow_event' | 'appointment' | 'admin_notify'
      aggregate_id    TEXT         NOT NULL,
      channel         TEXT         NOT NULL,                    -- 'zbs' | 'oa'
      template_id     TEXT,
      payload         JSONB        NOT NULL,                    -- validated OutboxPayload
      status          TEXT         NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'claimed', 'sent', 'failed', 'dead', 'skipped')),
      attempts        INT          NOT NULL DEFAULT 0,
      next_attempt_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
      claimed_at      TIMESTAMPTZ,                              -- set by the atomic claim; reaper resets stale ones
      last_error      JSONB,                                    -- structured ZaloApiError-derived record
      created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
      sent_at         TIMESTAMPTZ
    )
  `);
  // Self-migrate the status CHECK on an EXISTING table (RISK-4). On a fresh boot the
  // CREATE above installs the 6-value constraint, but prod `make prod-deploy` restarts
  // WITHOUT db:init, so on an already-created table the CREATE-IF-NOT-EXISTS is a no-op
  // and the OLD 5-value CHECK persists — inserting 'skipped' would violate it. DROP the
  // auto-named constraint then re-ADD the 6-value one; DROP IF EXISTS + ADD is idempotent
  // across boots (mirrors the F2 zalo_messages.dedup_key ALTER self-migration). MUST stay
  // identical to the ALTER pair in db/schema.sql section 8c.
  await query(`ALTER TABLE outbox_messages DROP CONSTRAINT IF EXISTS outbox_messages_status_check`);
  await query(`ALTER TABLE outbox_messages ADD CONSTRAINT outbox_messages_status_check CHECK (status IN ('pending', 'claimed', 'sent', 'failed', 'dead', 'skipped'))`);
  await query(`CREATE INDEX IF NOT EXISTS outbox_claim_idx  ON outbox_messages (next_attempt_at) WHERE status = 'pending'`);
  await query(`CREATE INDEX IF NOT EXISTS outbox_reap_idx   ON outbox_messages (claimed_at)      WHERE status = 'claimed'`);
  await query(`CREATE INDEX IF NOT EXISTS outbox_status_idx ON outbox_messages (status, created_at)`);
}

/**
 * Owner-side, boot-time heal of the outbox_messages INSERT grant for backend-api
 * (clinic_api). The TABLE self-heals every boot (ensureOutboxTable), but the GRANT only
 * landed during db:init — and `make prod-deploy` restarts WITHOUT db:init. So a DB whose
 * clinic_api role predates the grant never gets it, and the mini-app booking's producer
 * INSERT into outbox_messages (Invariant 7, same txn as the appointment upsert) is denied
 * → the whole booking transaction aborts → every booking returns 500. Mirror
 * grantOpsLogSink / grantAlertStateSink: the scheduler (DB OWNER, clinic_user) re-applies
 * the idempotent grant on every boot so a redeploy alone heals it.
 *
 * clinic_api only PRODUCES here (INSERT ... ON CONFLICT (dedup_key) DO NOTHING — the
 * scheduler owns claim/update/reap), so INSERT is the only privilege needed. MUST be
 * called ONLY from the owner container (index-scheduler) — clinic_api can't GRANT. No-op
 * when the clinic_api role is absent (dev without DB_API_PASSWORD). MAY throw — the caller
 * wraps it in a boot try/catch.
 */
export async function grantOutboxSink(): Promise<void> {
  const role = await query<{ ok: number }>(
    `SELECT 1 AS ok FROM pg_catalog.pg_roles WHERE rolname = 'clinic_api'`,
  );
  if ((role.rowCount ?? 0) === 0) return; // no clinic_api role (dev) — nothing to grant
  await query(`GRANT INSERT ON outbox_messages TO clinic_api`);
}

/**
 * INSERT ... ON CONFLICT (dedup_key) DO NOTHING. Returns the new row id, or null if
 * the dedup_key already existed (re-enqueue is a no-op). `exec` lets the caller run
 * it inside their own transaction (Invariant 7); defaults to the shared pool.
 */
// Default executor = the shared pool (a Pool satisfies Queryable). Callers pass their
// own PoolClient to run the INSERT inside an open transaction (Invariant 7).
export async function enqueueOutbox(row: OutboxEnqueue, exec: Queryable = getPool()): Promise<string | null> {
  const id = uuidv7();
  const res = await exec.query<{ id: string }>(
    `INSERT INTO outbox_messages
       (id, dedup_key, aggregate_type, aggregate_id, channel, template_id, payload, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'pending')
     ON CONFLICT (dedup_key) DO NOTHING
     RETURNING id`,
    [id, row.dedupKey, row.aggregateType, row.aggregateId, row.channel,
     row.templateId, JSON.stringify(row.payload)],
  );
  return res.rows[0]?.id ?? null;
}

// ── Row → typed OutboxMessage, validating every column (no `as` on domain shape) ──

function reqString(v: unknown, col: string): string {
  if (typeof v !== "string") throw new Error(`outbox row: column ${col} is not a string`);
  return v;
}

function reqDate(v: unknown, col: string): Date {
  if (!(v instanceof Date)) throw new Error(`outbox row: column ${col} is not a Date`);
  return v;
}

function optDate(v: unknown, col: string): Date | null {
  if (v === null || v === undefined) return null;
  return reqDate(v, col);
}

function reqAggregateType(v: unknown): OutboxAggregateType {
  if (v === "workflow_event" || v === "appointment" || v === "admin_notify") return v;
  throw new Error(`outbox row: invalid aggregate_type ${String(v)}`);
}

function reqChannel(v: unknown): OutboxChannel {
  if (v === "zbs" || v === "oa") return v;
  throw new Error(`outbox row: invalid channel ${String(v)}`);
}

function reqStatus(v: unknown): OutboxStatus {
  if (v === "pending" || v === "claimed" || v === "sent" || v === "failed" || v === "dead" || v === "skipped") return v;
  throw new Error(`outbox row: invalid status ${String(v)}`);
}

function optJsonObject(v: unknown): Record<string, unknown> | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "object") throw new Error("outbox row: last_error is not an object");
  return v as Record<string, unknown>;
}

/** Map a raw DB row to a typed OutboxMessage; throws if the payload is unparseable. */
function rowToOutbox(r: Record<string, unknown>): OutboxMessage {
  const payload = parseOutboxPayload(r["payload"]);
  if (payload === null) throw new Error(`outbox row ${String(r["id"])}: payload failed validation`);
  const attempts = Number(r["attempts"]);
  if (!Number.isInteger(attempts)) throw new Error("outbox row: attempts is not an integer");
  const templateId = r["template_id"];
  return {
    id: reqString(r["id"], "id"),
    dedup_key: reqString(r["dedup_key"], "dedup_key"),
    aggregate_type: reqAggregateType(r["aggregate_type"]),
    aggregate_id: reqString(r["aggregate_id"], "aggregate_id"),
    channel: reqChannel(r["channel"]),
    template_id: templateId === null || templateId === undefined ? null : reqString(templateId, "template_id"),
    payload,
    status: reqStatus(r["status"]),
    attempts,
    next_attempt_at: reqDate(r["next_attempt_at"], "next_attempt_at"),
    claimed_at: optDate(r["claimed_at"], "claimed_at"),
    last_error: optJsonObject(r["last_error"]),
    created_at: reqDate(r["created_at"], "created_at"),
    sent_at: optDate(r["sent_at"], "sent_at"),
  };
}

/**
 * Dead-letter a single "poison" claimed row whose columns failed validation — a row
 * rowToOutbox cannot map (unparseable payload, or an out-of-union aggregate_type/channel:
 * the table has NO CHECK on those). Direct UPDATE to 'dead' with an error reason; it
 * deliberately does NOT reuse markOutboxDead, because markOutboxDead re-parses the very
 * domain columns that are malformed (reqAggregateType) and would throw again. Fenced on
 * `status = 'claimed'` — the row was just claimed by the caller. Best-effort: never throws,
 * so it can never re-poison the batch it is trying to rescue.
 */
async function deadLetterPoisonRow(raw: Record<string, unknown>, reason: string): Promise<void> {
  const rawId = raw["id"];
  if (typeof rawId !== "string") {
    // No usable id — cannot target the row. Log so ops can find it; the reaper will
    // eventually reset the orphaned 'claimed' row, but it may re-poison until pruned.
    logger.error("outbox:claim", "poison outbox row with no string id — cannot dead-letter", { reason });
    return;
  }
  try {
    await query(
      `UPDATE outbox_messages
          SET status = 'dead', claimed_at = NULL, last_error = $2::jsonb
        WHERE id = $1 AND status = 'claimed'`,
      [rawId, JSON.stringify({ poison: true, message: reason })],
    );
    logger.error("outbox:claim", "dead-lettered unparseable outbox row (poison-row quarantine)", { id: rawId, reason });
  } catch (err) {
    // Even the dead-letter UPDATE failing must not abort the claim — log and move on.
    logger.error("outbox:claim", "failed to dead-letter poison outbox row", { id: rawId, reason, err: String(err) });
  }
}

/**
 * Atomic claim — used by the F2 worker. Marks a due 'pending' batch 'claimed' with
 * FOR UPDATE SKIP LOCKED so concurrent drains never hand out the same row. Exported
 * here so F1 can integration-test the claim SQL.
 *
 * POISON-ROW RESILIENCE: the batch is already committed 'claimed' before we map it, so a
 * throw here would strand the whole claimed batch (the reaper resets it → re-claimed →
 * re-poisoned every tick, stalling ALL delivery with no dead-letter, no self-heal). So map
 * each row in its own try/catch: a row that fails validation is dead-lettered out-of-band
 * (leaves rotation) and dropped from the result; every valid row is still returned and
 * delivered. A single malformed row can never poison the batch.
 */
export async function claimOutboxBatch(limit: number): Promise<OutboxMessage[]> {
  const res = await query<Record<string, unknown>>(
    `UPDATE outbox_messages
        SET status = 'claimed', claimed_at = now()
      WHERE id IN (
        SELECT id FROM outbox_messages
         WHERE status = 'pending' AND next_attempt_at <= now()
         ORDER BY next_attempt_at
         FOR UPDATE SKIP LOCKED
         LIMIT $1
      )
      RETURNING *`,
    [limit],
  );
  const claimed: OutboxMessage[] = [];
  for (const raw of res.rows) {
    let msg: OutboxMessage;
    try {
      msg = rowToOutbox(raw);
    } catch (err) {
      // Poison row — quarantine it so it leaves rotation and cannot stall the pipeline.
      await deadLetterPoisonRow(raw, err instanceof Error ? err.message : String(err));
      continue;
    }
    claimed.push(msg);
  }
  return claimed;
}

/**
 * Reset rows stuck in 'claimed' older than ttlMinutes → 'pending', attempts+1
 * (Invariant 3 — the outbox reaper). A crashed worker leaves a row 'claimed'; this
 * makes it eligible again. Returns the number of rows reaped.
 */
export async function reapStaleOutboxClaims(ttlMinutes: number): Promise<number> {
  const res = await query(
    `UPDATE outbox_messages
        SET status = 'pending',
            attempts = attempts + 1,
            claimed_at = NULL,
            next_attempt_at = now(),
            last_error = jsonb_build_object('reaped', true, 'message', 'claim exceeded TTL')
      WHERE status = 'claimed'
        AND claimed_at < now() - make_interval(mins => $1)`,
    [ttlMinutes],
  );
  return res.rowCount ?? 0;
}

// ── Outcome writers (used by the F2 delivery worker) ──────────────────────────
// Each records one terminal/transitional outcome for a claimed row. The single
// retry stack lives here: 'sent' | 'pending' (retry, attempts+1 + backoff) | 'dead'.
//
// CLAIM FENCE (CRIT-2): every write carries `AND status = 'claimed'` and reports
// whether a row was actually updated. A slow worker whose claim the reaper already
// reset to 'pending' (TTL exceeded) must NOT overwrite that row — its UPDATE matches
// 0 rows and the worker treats the send as lost, not done. Without the fence a
// tardy 'sent' write would silently mask a row the reaper legitimately re-queued
// (and a tardy 'retry' would clobber the reaper's attempt bump).

/**
 * A delivered row → 'sent'. sent_at stamped, claim released. Returns true iff a
 * still-'claimed' row was updated; false means the claim was lost to the reaper.
 */
export async function markOutboxSent(id: string): Promise<boolean> {
  const res = await query(
    `UPDATE outbox_messages
        SET status = 'sent', sent_at = now(), claimed_at = NULL
      WHERE id = $1 AND status = 'claimed'`,
    [id],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Drain-time mute suppression (RISK-4) → terminal 'skipped'. Distinct from 'dead'
 * (delivery permanently failed) and from the sent-ledger skip (which resolves to
 * 'sent'): the clinic muted notifications while this workflow_event row sat queued, so
 * it is dropped WITHOUT any send and WITHOUT a retry. Fenced on `status = 'claimed'`
 * exactly like markOutboxSent — a row the reaper already reset is not clobbered.
 * Returns true iff a still-'claimed' row was updated; false means the claim was lost.
 */
export async function markOutboxSkipped(id: string): Promise<boolean> {
  const res = await query(
    `UPDATE outbox_messages
        SET status = 'skipped', claimed_at = NULL
      WHERE id = $1 AND status = 'claimed'`,
    [id],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Re-queue a claimed row for the next tick WITHOUT bumping attempts (RISK-4 "defer").
 * Used when the notifications state is "unknown" (a transient settings-read failure): a
 * workflow_event must neither send nor terminally skip, and — critically — must NOT be
 * pushed toward the dead-letter ceiling by a settings blip, so `attempts` is left
 * untouched (unlike the reaper, which bumps attempts+1). Fenced on `status = 'claimed'`.
 * Returns true iff a still-'claimed' row was re-queued; false means the claim was lost.
 */
export async function releaseOutboxClaim(id: string): Promise<boolean> {
  const res = await query(
    `UPDATE outbox_messages
        SET status = 'pending', claimed_at = NULL, next_attempt_at = now()
      WHERE id = $1 AND status = 'claimed'`,
    [id],
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * A retryable failure → back to 'pending' with the bumped attempt count and the
 * computed next_attempt_at (backoff). Claim released so the claim scan can re-hand
 * it once next_attempt_at is due. last_error keeps the structured ZaloApiError record.
 * Returns true iff a still-'claimed' row was updated; false means the claim was lost.
 */
export async function markOutboxRetry(
  id: string,
  attempts: number,
  nextAttemptAt: Date,
  lastError: Record<string, unknown> | null,
): Promise<boolean> {
  const res = await query(
    `UPDATE outbox_messages
        SET status = 'pending',
            attempts = $2,
            next_attempt_at = $3,
            claimed_at = NULL,
            last_error = $4::jsonb
      WHERE id = $1 AND status = 'claimed'`,
    [id, attempts, nextAttemptAt, lastError === null ? null : JSON.stringify(lastError)],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Enough context for the dead-letter alert email — one line per newly-dead row. */
export interface DeadLetterRow {
  id: string;
  dedup_key: string;
  aggregate_type: OutboxAggregateType;
  aggregate_id: string;
  last_error: Record<string, unknown> | null;
}

/**
 * A permanent failure (non-retryable, or retryable at the attempts ceiling) → 'dead'.
 * Fenced on `status = 'claimed'` (CRIT-2): returns the dead row's identity + last_error
 * so the worker can dead-letter alert on it exactly once (a row transitions to 'dead'
 * one time). null if the row vanished OR the claim was already lost to the reaper.
 */
export async function markOutboxDead(
  id: string,
  attempts: number,
  lastError: Record<string, unknown> | null,
): Promise<DeadLetterRow | null> {
  const res = await query<Record<string, unknown>>(
    `UPDATE outbox_messages
        SET status = 'dead',
            attempts = $2,
            claimed_at = NULL,
            last_error = $3::jsonb
      WHERE id = $1 AND status = 'claimed'
      RETURNING id, dedup_key, aggregate_type, aggregate_id, last_error`,
    [id, attempts, lastError === null ? null : JSON.stringify(lastError)],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: reqString(row["id"], "id"),
    dedup_key: reqString(row["dedup_key"], "dedup_key"),
    aggregate_type: reqAggregateType(row["aggregate_type"]),
    aggregate_id: reqString(row["aggregate_id"], "aggregate_id"),
    last_error: optJsonObject(row["last_error"]),
  };
}
