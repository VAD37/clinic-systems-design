# Phase F — Patient-Event Outbox + Delivery Worker + Reconciler — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL — use `superpowers:subagent-driven-development` (or `superpowers:executing-plans`) to execute this plan **one PR at a time**. Each PR below is independently testable, ends green (`tsc --noEmit` + `npm test` + the relevant `test:*` project), and is reviewed + merged to `dev` by the main thread before the next PR starts. Steps use checkbox (`- [ ]`) syntax. Do **not** batch PRs together.

**Goal:** Replace every fire-and-forget outbound Zalo send with a transactional outbox — a durable `outbox_messages` queue that producers write in the same transaction as their state change, drained by a single-instance worker with bounded backoff and dead-lettering, backstopped by a watermark-bounded reconciler that rebuilds missing delivery intents from DB state.

**Architecture:** Producers (3 workflow handlers + the mini-app booking route) stop calling `shared/zalo/` inline; they `INSERT` an `outbox_messages` row **inside the transaction that advances their state**. A `setInterval` worker in `backend-scheduler` claims rows with `FOR UPDATE SKIP LOCKED`, sends them through the existing `shared/zalo/` layer, and records the outcome — retryable failures back off, permanent ones dead-letter and email. A 30-min reconciler derives missing `prescription_delivery` events from `vietmis_prescriptions`, bounded by a persisted `reconcile_watermark` seeded to the deploy timestamp so the first pass can never backfill historical prescriptions.

**Tech Stack:** TypeScript strict, Node 20, Postgres (`pg`), the existing `shared/zalo/` OA+ZBS HTTP layer, `nodemailer` (via `services/healthcheck/notify.ts` — already built), `node-cron` + `setInterval`, vitest projects. **No broker, no new always-on container, no new runtime dependency** — the queue is a table, the worker a `setInterval`.

## Global Constraints

- All env access via `backend/src/shared/config.ts` — never read `process.env` elsewhere. New knobs are added there.
- Shared types in `backend/src/shared/schema.ts`; canonical DDL in `backend/src/db/schema.sql` (applied by `npm run db:init`).
- **All new tables ALSO self-create on startup** (`ensureOutboxTable`, `ensureReconcileWatermarkTable`) wired at the scheduler entrypoint — because `make prod-deploy` restarts containers **without** running `db:init` (identical pattern to `ensureAlertStateTable` / `ensureOpsLogTable` / `ensureMetricViews`). The `schema.sql` block and the `ensure*` DDL text MUST stay byte-identical.
- No `any` without an explaining comment; no `as X` on external data (DB JSONB, Zalo responses) — parse explicitly, return `null` on failure; explicit return types on all exported functions.
- Before **every** commit: `cd backend && npx tsc --noEmit && npm test`, plus the matching `test:*` project when the PR touched DB/workflow/delivery code.
- Scheduler stays single-instance (replicas = 1). `ZALO_CAN_REFRESH_TOKENS=true` only in the scheduler container.
- New cron cadences are code constants in `scheduler.ts` (no DB toggles) — redeploy to change.
- Outbound patient messages stay gated by the single `notifications_enabled` settings row (`shared/db/notifications.ts`), checked **producer-side** exactly as today.
- Base branch: `dev` — **never** base on or push to `master`. Each PR: `gh pr create --base dev`, do not merge (the main thread merges).
- Commit footer: `Co-Authored-By: Claude Fable 5 <noreply@anthropic.com>`. PR body footer: `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.

---

## Invariant → step map (the corrected design, encoded)

The corrected design (Phase B.2) mandates 9 invariants. Each maps to concrete steps:

| # | Invariant | Where enforced |
|---|---|---|
| 1 | **Single retry stack** — `outbox_messages` owns `attempts`/`next_attempt_at`/backoff/`dead`; events get NO second attempts/backoff column set | F1 DDL (attempts/next_attempt_at/status='dead' on outbox only); F3 retires the event-level `recordSendFailure`/`markEventForRetry` send-retry from the handlers (handlers no longer send) |
| 2 | **At-least-once, not exactly-once** — `dedup_key` UNIQUE + `sent` short-circuit; Zalo-side dedup UNVERIFIED | F1 `dedup_key text UNIQUE`; delivery-semantics note in F1; F2 worker skips already-`sent` rows |
| 3 | **Outbox reaper** — `claimed` older than TTL → `pending`, `attempts+1` | F1 `reapStaleOutboxClaims()` + test; F2 registers its cron |
| 4 | **Worker claim** — `FOR UPDATE SKIP LOCKED` batch; bounded exponential backoff keyed on `isRetryable`; terminal/`dead` → alert email | F2 claim SQL, `computeBackoffMs`, `decideOutcome`, dead-letter email |
| 5 | **Reconciler watermark** — first-deploy watermark = deploy timestamp (NOT epoch); only prescriptions/events at/after watermark | F4 `ensureReconcileWatermarkTable` seeds `now()`; "no historical spam" guard test |
| 6 | **`notifications_enabled` gate preserved** — off → event `skipped`, no send; gate stays producer-side | F3 keeps the gate inside each handler, checked before enqueue; off → `markEventSkipped`, no outbox row |
| 7 | **Enqueue in the same transaction as the state write** — no fire-and-forget gap | F1 `enqueueOutbox(exec, …)` + `withTransaction`; F3 wraps event-advance + enqueue (and booking-insert + enqueue) in one txn |
| 8 | **Job-name stability** — new `scheduler_run_log` job_names are additive; never rename existing | F2/F4/F5 add `cron-outbox-worker`, `cron-outbox-reaper`, `cron-reconciler`, `cron-tags-rebuild` to the `JobName` union; touch no existing name |
| 9 | **Self-create on startup** — `ensureOutboxTable` / `ensureReconcileWatermarkTable` wired at scheduler entrypoint (owner role) | F1 wires `ensureOutboxTable`; F4 wires `ensureReconcileWatermarkTable`, both in `index-scheduler.ts` boot |

### Scope boundaries resolved against the design docs (read before starting)

- **Outbox reaper only, not the event reaper.** `data-and-contracts.md` describes "one reaper job, both tables" (events **and** outbox). Adding event claim columns (`claimed_at`/`claimed_by` + a `'claimed'` event status + atomic-CAS event claim) is a **separate System-3 change** not enumerated in roadmap Task F.1. This plan ships the **outbox** reaper only. `patient_workflow_events` keeps its current `pending|running|done|failed|skipped` statuses. Invariant 3 (the outbox reaper) is fully satisfied; the event-claim/event-reaper work is explicitly out of these 6 PRs.
- **`notifications_enabled` off → no outbox row.** `delivery-and-outbox.md` "Mute semantics" states the gate is producer-side and "System 3 checks it before a row is ever enqueued" — so OFF means the event is `skipped` and **no** outbox row is created (there is nothing to deliver). This matches today's behavior exactly (event `skipped`, patient gets nothing). Where the task brief says "record the event/outbox row as `skipped`", the operative record is the **event** row; there is no `skipped` outbox row.
- **`last_error` is structured JSON derived from `ZaloApiError`, not the full `AppError` taxonomy.** `readme.md` §5.2's `AppError` is a P1 contract that is **absent** in code (per `drift.md`). The worker consumes `ZaloApiError.isRetryable` directly (as `send-failure.ts` already does) and stores `last_error = { code, category, retryable, message }`. This satisfies "structured error persisted, no flatten-to-`.message`" without depending on an unbuilt module.
- **Post-cutover, `event.status='done'` means "intent durably enqueued".** After F3 the handlers no longer send, so the existing health dimensions (`notify-activity`, `zalo-delivery`) and `v_daily_messages` that read `patient_workflow_events.status` measure *enqueue*, which at this clinic's volume the worker converts to a real send within seconds. The authoritative "actually sent" signal is `zalo_messages` + the outbox `sent` status; true send failures now surface via outbox `dead` → the new `outbox-deadletter` health dimension + dead-letter email (F2). Re-pointing `v_daily_messages`/`notify-activity` to `zalo_messages` is a **follow-up** noted in F6's runbook section, not done in these PRs (keeps each PR bounded and green).

---

## PR breakdown

| PR | Scope | Files (new / modified) | Depends on |
|---|---|---|---|
| **F1** | `outbox_messages` DDL + `ensureOutboxTable` + reaper + enqueue (single retry stack) + `withTransaction` + types | +`shared/db/outbox.ts`, +2 tests; mod `db/schema.sql`, `db/client.ts`, `shared/schema.ts`, `shared/config.ts`, `index-scheduler.ts` | — |
| **F2** | Worker loop: claim (`FOR UPDATE SKIP LOCKED`), backoff, send, `sent`/`failed`/`dead`, dead-letter email + health dimension; register worker + reaper crons | +`services/delivery/worker.ts`, +`services/delivery/deliver.ts`, +2 tests, +1 health test; mod `scheduler.ts`, `shared/schema.ts`, `services/healthcheck/{report,probes,run}.ts` | F1 |
| **F3** | Cut over 3 workflow handlers + booking-confirm to enqueue-in-transaction; preserve `notifications_enabled` skip | mod `handle-prescription-delivery.ts`, `handle-return-reminder.ts`, `handle-post-checkup.ts`, `shared/db/workflows.ts`, `index-api.ts`; +`shared/zalo/outbox-envelope.ts`, +3 tests | F1, F2 |
| **F4** | Reconciler + `reconcile_watermark` table + `cron-reconciler`; first-deploy watermark = deploy ts; rebuild missing events; "no historical spam" guard | +`services/delivery/reconciler.ts`, +`shared/db/workflow-state.ts`, +2 tests; mod `db/schema.sql`, `shared/schema.ts`, `shared/config.ts`, `scheduler.ts`, `index-scheduler.ts` | F1, F3 |
| **F5** | Tags-rebuild job — `clients.tags` derived from events; `cron-tags-rebuild`; tests | +`services/delivery/tags-rebuild.ts`, +2 tests; mod `shared/schema.ts`, `scheduler.ts` | F3 |
| **F6** | Recovery runbook section appended to `docs/operations/runbook.md` (doc-only, written at execution time) | mod `docs/operations/runbook.md` | F1–F5 |

Interface contracts flow forward only: F1 defines the outbox types + enqueue/claim/reaper helpers → F2 consumes them for the worker → F3 consumes `enqueueOutbox` + the envelope builder → F4/F5 consume the event/prescription tables. Type names are fixed in F1 and reused verbatim downstream.

---

### PR F1 — Outbox table, enqueue, reaper, single retry stack

**Files:**
- Create: `backend/src/shared/db/outbox.ts`
- Create: `backend/tests/unit/outbox/outbox-helpers.test.ts`
- Create: `backend/tests/integration/outbox/outbox-db.test.ts`
- Modify: `backend/src/db/schema.sql` (canonical `outbox_messages` DDL + indexes + version bump)
- Modify: `backend/src/db/client.ts` (add `Queryable` + `withTransaction`)
- Modify: `backend/src/shared/schema.ts` (outbox types)
- Modify: `backend/src/shared/config.ts` (add `config.outbox`)
- Modify: `backend/src/index-scheduler.ts` (wire `ensureOutboxTable` at boot)

**Interfaces produced (F2/F3/F4 rely on these exact signatures):**

```ts
// shared/schema.ts
export type OutboxStatus = "pending" | "claimed" | "sent" | "failed" | "dead";
export type OutboxAggregateType = "workflow_event" | "appointment" | "admin_notify";
export type OutboxChannel = "zbs" | "oa";

/** Validated JSON payload stored in outbox_messages.payload. Discriminated by `kind`. */
export type OutboxPayload =
  | {
      kind: "template";                                    // ZBS/OA registered-template send
      recipient: { phone: string | null; zaloId: string | null };
      templateId: string;
      params: Record<string, string>;                      // already DD/MM/YYYY-formatted, non-empty
    }
  | {
      kind: "oa_text";                                     // free-text OA CS message (admin notify)
      recipient: { zaloId: string };
      text: string;
    };

export type OutboxMessage = {
  id: string;                    // UUIDv7
  dedup_key: string;
  aggregate_type: OutboxAggregateType;
  aggregate_id: string;
  channel: OutboxChannel;
  template_id: string | null;
  payload: OutboxPayload;
  status: OutboxStatus;
  attempts: number;
  next_attempt_at: Date;
  claimed_at: Date | null;
  last_error: Record<string, unknown> | null;
  created_at: Date;
  sent_at: Date | null;
};

export type OutboxEnqueue = {
  dedupKey: string;
  aggregateType: OutboxAggregateType;
  aggregateId: string;
  channel: OutboxChannel;
  templateId: string | null;
  payload: OutboxPayload;
};
```

```ts
// db/client.ts
import type { PoolClient } from "pg";
export interface Queryable { query: PoolClient["query"]; }   // Pool and PoolClient both satisfy this
export function withTransaction<T>(fn: (c: PoolClient) => Promise<T>): Promise<T>;
```

```ts
// shared/db/outbox.ts
export function ensureOutboxTable(): Promise<void>;
/** INSERT ... ON CONFLICT (dedup_key) DO NOTHING. Returns the new row id, or null if the
 *  dedup_key already existed (re-enqueue is a no-op). `exec` lets the caller run it inside
 *  their own transaction (Invariant 7); defaults to the shared pool. */
export function enqueueOutbox(row: OutboxEnqueue, exec?: Queryable): Promise<string | null>;
/** Atomic claim — used by the F2 worker. Exported here so F1 can integration-test the SQL. */
export function claimOutboxBatch(limit: number): Promise<OutboxMessage[]>;
/** Reset rows stuck in 'claimed' older than ttlMinutes → 'pending', attempts+1 (Invariant 3).
 *  Returns the number of rows reaped. */
export function reapStaleOutboxClaims(ttlMinutes: number): Promise<number>;
```

**TDD steps:**

- [ ] **Step 1 — write the failing unit test** (`backend/tests/unit/outbox/outbox-helpers.test.ts`). This covers the two pure pieces F1 must get right without a DB: the `dedup_key` format and payload validation. Add a pure exported `buildDedupKey` + `parseOutboxPayload` to `outbox.ts` (validation-at-boundary — no `as` on JSONB).

```ts
import { describe, it, expect } from "vitest";
import { buildDedupKey, parseOutboxPayload } from "../../../src/shared/db/outbox";

describe("buildDedupKey", () => {
  it("is type:id:stage — stable, never a timestamp", () => {
    expect(buildDedupKey("workflow_event", "DT260225004", "prescription_delivery"))
      .toBe("workflow_event:DT260225004:prescription_delivery");
  });
});

describe("parseOutboxPayload", () => {
  it("accepts a well-formed template payload", () => {
    const p = parseOutboxPayload({
      kind: "template",
      recipient: { phone: "0900000000", zaloId: null },
      templateId: "563442",
      params: { customer_name: "A", id: "DT1", doctor_name: "BS", next_date: "01/03/2026" },
    });
    expect(p?.kind).toBe("template");
  });
  it("returns null on unknown kind (no throw, no `as`)", () => {
    expect(parseOutboxPayload({ kind: "carrier-pigeon" })).toBeNull();
  });
  it("returns null when template params contain a non-string value", () => {
    expect(parseOutboxPayload({
      kind: "template", recipient: { phone: "x", zaloId: null },
      templateId: "1", params: { next_date: 42 },
    })).toBeNull();
  });
});
```

- [ ] **Step 2 — run it, expect FAIL** (module/exports absent):
  `cd backend && npx vitest run --project=unit tests/unit/outbox/outbox-helpers.test.ts`

- [ ] **Step 3 — add the canonical DDL to `db/schema.sql`** (place after section 8b `patient_workflow_events`; keep the trailing `schema_version` bump). This is the source of truth; `ensureOutboxTable` must mirror it byte-for-byte.

```sql
-- ── 8c. Outbox Messages (transactional outbox — System 4) ─────────────────────
-- Durable outbound-intent queue. Producers (workflow handlers, booking route) INSERT
-- a row IN THE SAME TRANSACTION as their state change; the delivery worker claims it
-- (FOR UPDATE SKIP LOCKED), sends via shared/zalo, and records the outcome. This table
-- is the ONLY retry/backoff/dead-letter machinery in the system — patient_workflow_events
-- carry none (single retry stack). dedup_key is stable (type:id:stage), never a timestamp,
-- so a re-enqueue is a no-op and can be handed to Zalo as an idempotency hint.
-- Also self-created on scheduler startup (ensureOutboxTable) — make prod-deploy restarts
-- without db:init. The DDL text here and in ensureOutboxTable() MUST stay identical.
CREATE TABLE IF NOT EXISTS outbox_messages (
  id              UUID         PRIMARY KEY,                 -- UUIDv7, generated in app code
  dedup_key       TEXT         UNIQUE NOT NULL,             -- stable idempotency key (NOT a timestamp)
  aggregate_type  TEXT         NOT NULL,                    -- 'workflow_event' | 'appointment' | 'admin_notify'
  aggregate_id    TEXT         NOT NULL,
  channel         TEXT         NOT NULL,                    -- 'zbs' | 'oa'
  template_id     TEXT,
  payload         JSONB        NOT NULL,                    -- validated OutboxPayload
  status          TEXT         NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'claimed', 'sent', 'failed', 'dead')),
  attempts        INT          NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
  claimed_at      TIMESTAMPTZ,                              -- set by the atomic claim; reaper resets stale ones
  last_error      JSONB,                                    -- structured ZaloApiError-derived record
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);

-- Claim scan: cheapest lookup of the next due 'pending' batch.
CREATE INDEX IF NOT EXISTS outbox_claim_idx     ON outbox_messages (next_attempt_at)
  WHERE status = 'pending';
-- Reaper scan: stale 'claimed' rows by age.
CREATE INDEX IF NOT EXISTS outbox_reap_idx      ON outbox_messages (claimed_at)
  WHERE status = 'claimed';
-- Health/backlog scans + dead-letter counts.
CREATE INDEX IF NOT EXISTS outbox_status_idx    ON outbox_messages (status, created_at);
```

  Bump `schema_version` to `0.20.0` (the `INSERT INTO clinic_config … 'schema_version'` line and the header comment).

- [ ] **Step 4 — add `Queryable` + `withTransaction` to `db/client.ts`:**

```ts
import { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
// ...
export interface Queryable { query: PoolClient["query"]; }

/** Run fn inside a single transaction on one pooled client. Commits on resolve,
 *  rolls back on throw, always releases the client. This is the primitive that makes
 *  "enqueue the outbox row in the same transaction as the state change" possible. */
export async function withTransaction<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch { /* connection already broken */ }
    throw err;
  } finally {
    client.release();
  }
}
```

- [ ] **Step 5 — add `config.outbox`** to `shared/config.ts` (env via config, single source):

```ts
  outbox: {
    // How often the worker drains the queue. Sub-minute so a fresh 'pending' row (enqueued
    // by a producer) is delivered within seconds at this clinic's volume.
    workerIntervalMs: Number(optional("OUTBOX_WORKER_INTERVAL_MS", "15000")),
    // Rows claimed per tick (FOR UPDATE SKIP LOCKED LIMIT).
    batchSize: Number(optional("OUTBOX_BATCH_SIZE", "20")),
    // A row 'claimed' longer than this (worker crashed mid-send) is reaped → 'pending'.
    claimTtlMinutes: Number(optional("OUTBOX_CLAIM_TTL_MINUTES", "10")),
    // How often the reaper runs.
    reaperIntervalMs: Number(optional("OUTBOX_REAPER_INTERVAL_MS", "60000")),
    // Attempts ceiling before a retryable failure dead-letters. Reuses the existing
    // send-attempts semantics (config.zalo.sendMaxAttempts default 5).
    maxAttempts: Number(optional("OUTBOX_MAX_ATTEMPTS", "5")),
    // Bounded exponential backoff: min(baseMs * 2^(attempts-1), capMs) + jitter.
    backoffBaseMs: Number(optional("OUTBOX_BACKOFF_BASE_MS", "60000")),   // 1 min
    backoffCapMs: Number(optional("OUTBOX_BACKOFF_CAP_MS", "3600000")),   // 1 h
  },
```

- [ ] **Step 6 — implement `shared/db/outbox.ts`** (make Step 1 pass; `ensureOutboxTable`/`enqueueOutbox`/`claimOutboxBatch`/`reapStaleOutboxClaims` used by later PRs). Full `ensureOutboxTable` DDL = the `schema.sql` block above (identical). Key bodies:

```ts
import { v7 as uuidv7 } from "uuid";
import { query, type Queryable } from "../../db/client";
import type {
  OutboxAggregateType, OutboxEnqueue, OutboxMessage, OutboxPayload, OutboxStatus,
} from "../schema";

export function buildDedupKey(type: OutboxAggregateType, id: string, stage: string): string {
  return `${type}:${id}:${stage}`;
}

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
    if (phone !== null && typeof phone !== "string") return null;
    if (zaloId !== null && typeof zaloId !== "string") return null;
    return {
      kind: "template",
      recipient: { phone: (phone as string | null) ?? null, zaloId: (zaloId as string | null) ?? null },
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

export async function ensureOutboxTable(): Promise<void> {
  await query(`CREATE TABLE IF NOT EXISTS outbox_messages ( /* …identical to schema.sql 8c… */ )`);
  await query(`CREATE INDEX IF NOT EXISTS outbox_claim_idx  ON outbox_messages (next_attempt_at) WHERE status = 'pending'`);
  await query(`CREATE INDEX IF NOT EXISTS outbox_reap_idx   ON outbox_messages (claimed_at)      WHERE status = 'claimed'`);
  await query(`CREATE INDEX IF NOT EXISTS outbox_status_idx ON outbox_messages (status, created_at)`);
}

export async function enqueueOutbox(row: OutboxEnqueue, exec: Queryable = { query }): Promise<string | null> {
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

function rowToOutbox(r: Record<string, unknown>): OutboxMessage { /* map + parseOutboxPayload; throw if payload unparseable */ }

export async function claimOutboxBatch(limit: number): Promise<OutboxMessage[]> {
  const res = await query(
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
  return res.rows.map(rowToOutbox);
}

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
```

- [ ] **Step 7 — run the unit test, expect PASS:**
  `cd backend && npx vitest run --project=unit tests/unit/outbox/outbox-helpers.test.ts`

- [ ] **Step 8 — write the failing integration test** (`backend/tests/integration/outbox/outbox-db.test.ts`) — proves the transactional guarantee, dedup, and reaper against `clinic_test`:

```ts
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { query, withTransaction } from "../../../src/db/client";
import { ensureOutboxTable, enqueueOutbox, claimOutboxBatch, reapStaleOutboxClaims } from "../../../src/shared/db/outbox";
import type { OutboxEnqueue } from "../../../src/shared/schema";

const sample = (dedup: string): OutboxEnqueue => ({
  dedupKey: dedup, aggregateType: "workflow_event", aggregateId: "DT99TEST01",
  channel: "zbs", templateId: "563442",
  payload: { kind: "template", recipient: { phone: "0900000000", zaloId: null }, templateId: "563442", params: { id: "DT99TEST01" } },
});

describe("outbox_messages", () => {
  beforeAll(async () => { await ensureOutboxTable(); });
  afterEach(async () => { await query("DELETE FROM outbox_messages WHERE aggregate_id LIKE 'DT99%'"); });

  it("enqueue rolls back with the surrounding transaction (Invariant 7)", async () => {
    await expect(withTransaction(async (c) => {
      await enqueueOutbox(sample("workflow_event:DT99TEST01:rollback"), c);
      throw new Error("force rollback");
    })).rejects.toThrow("force rollback");
    const res = await query("SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = 'workflow_event:DT99TEST01:rollback'");
    expect(res.rows[0].n).toBe(0);
  });

  it("re-enqueue of the same dedup_key is a no-op (returns null, no duplicate row)", async () => {
    const first = await enqueueOutbox(sample("workflow_event:DT99TEST01:dedup"));
    const second = await enqueueOutbox(sample("workflow_event:DT99TEST01:dedup"));
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    const res = await query("SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = 'workflow_event:DT99TEST01:dedup'");
    expect(res.rows[0].n).toBe(1);
  });

  it("claimOutboxBatch marks rows claimed and does not re-hand a claimed row", async () => {
    await enqueueOutbox(sample("workflow_event:DT99TEST01:claim"));
    const first = await claimOutboxBatch(10);
    expect(first.map((r) => r.dedup_key)).toContain("workflow_event:DT99TEST01:claim");
    const second = await claimOutboxBatch(10);
    expect(second.map((r) => r.dedup_key)).not.toContain("workflow_event:DT99TEST01:claim");
  });

  it("reaper resets a stale claimed row to pending and bumps attempts", async () => {
    await enqueueOutbox(sample("workflow_event:DT99TEST01:reap"));
    await claimOutboxBatch(10);
    await query("UPDATE outbox_messages SET claimed_at = now() - interval '30 minutes' WHERE dedup_key = 'workflow_event:DT99TEST01:reap'");
    const reaped = await reapStaleOutboxClaims(10);
    expect(reaped).toBeGreaterThanOrEqual(1);
    const res = await query("SELECT status, attempts FROM outbox_messages WHERE dedup_key = 'workflow_event:DT99TEST01:reap'");
    expect(res.rows[0].status).toBe("pending");
    expect(res.rows[0].attempts).toBe(1);
  });
});
```

- [ ] **Step 9 — run it, expect FAIL** then implement (Step 6 already wrote the helpers; ensure `rowToOutbox` maps every column and `parseOutboxPayload` is applied to `payload`). Re-run to PASS:
  `cd backend && npx vitest run --project=integration tests/integration/outbox/outbox-db.test.ts`

- [ ] **Step 10 — wire `ensureOutboxTable` at the scheduler entrypoint** (Invariant 9) in `index-scheduler.ts`, in the boot IIFE alongside `ensureOpsLogTable` / `ensureMetricViews` (owner role = the scheduler runs as `clinic_user`):

```ts
import { ensureOutboxTable } from "./shared/db/outbox";
// …inside the boot IIFE, non-fatal like the others:
try {
  await ensureOutboxTable();
  logger.info("scheduler", "outbox_messages table ensured");
} catch (err) {
  logger.warn("scheduler", "ensureOutboxTable failed — outbox delivery degraded", { err: String(err) });
}
```

- [ ] **Step 11 — add outbox types to `shared/schema.ts`** (the `OutboxStatus`/`OutboxMessage`/`OutboxPayload`/`OutboxEnqueue` block above).

- [ ] **Step 12 — full verification + commit:**
  `cd backend && npx tsc --noEmit && npm test && npm run test:integration`
  Commit: `feat(outbox): outbox_messages table, in-txn enqueue, reaper, single retry stack`

---

### PR F2 — Delivery worker: claim → send → record → backoff/dead-letter

**Files:**
- Create: `backend/src/services/delivery/deliver.ts` (payload → `shared/zalo` send, injectable `SendFn`)
- Create: `backend/src/services/delivery/worker.ts` (pure `computeBackoffMs` + `decideOutcome`, plus the loop `runOutboxDrainOnce`)
- Create: `backend/tests/unit/delivery/worker-logic.test.ts`
- Create: `backend/tests/integration/delivery/worker-drain.test.ts`
- Create: `backend/tests/unit/healthcheck/outbox-deadletter.test.ts`
- Modify: `backend/src/services/scheduler/scheduler.ts` (register worker interval + reaper cron)
- Modify: `backend/src/shared/schema.ts` (add `cron-outbox-worker`, `cron-outbox-reaper` to `JobName`)
- Modify: `backend/src/services/healthcheck/{report.ts,probes.ts,run.ts}` (add `outbox-deadletter` dimension)

**Interfaces consumed (from F1):** `claimOutboxBatch(limit)`, `reapStaleOutboxClaims(ttl)`, `OutboxMessage`, `OutboxPayload`, `config.outbox.*`.

**Interfaces produced:**

```ts
// services/delivery/deliver.ts
export type SendFn = (payload: OutboxPayload) => Promise<string>;   // resolves to Zalo message_id, throws ZaloApiError/Error
export const defaultDeliver: SendFn;                                // routes payload → shared/zalo helpers

// services/delivery/worker.ts
export interface OutboxOutcome {
  next: "sent" | "retry" | "dead";
  attempts: number;
  nextAttemptAt: Date | null;      // set only when next === "retry"
  lastError: Record<string, unknown> | null;
}
export function computeBackoffMs(attempts: number, baseMs: number, capMs: number): number;
export function decideOutcome(err: unknown | null, attempts: number, maxAttempts: number, nowMs: number, baseMs: number, capMs: number): OutboxOutcome;
export function runOutboxDrainOnce(deps?: { deliver?: SendFn; batchSize?: number }): Promise<{ sent: number; retried: number; dead: number }>;
```

**TDD steps:**

- [ ] **Step 1 — failing unit test for the pure decision logic** (`tests/unit/delivery/worker-logic.test.ts`). This is where backoff + the state machine live, injected-error, no DB/network:

```ts
import { describe, it, expect } from "vitest";
import { ZaloApiError } from "../../../src/shared/zalo/errors";
import { computeBackoffMs, decideOutcome } from "../../../src/services/delivery/worker";

const BASE = 60_000, CAP = 3_600_000, MAX = 5, NOW = 1_000_000;

describe("computeBackoffMs", () => {
  it("is bounded exponential: min(base*2^(n-1), cap)", () => {
    expect(computeBackoffMs(1, BASE, CAP)).toBe(60_000);      // 1st retry
    expect(computeBackoffMs(2, BASE, CAP)).toBe(120_000);
    expect(computeBackoffMs(3, BASE, CAP)).toBe(240_000);
    expect(computeBackoffMs(99, BASE, CAP)).toBe(CAP);        // capped
  });
});

describe("decideOutcome", () => {
  it("no error → sent", () => {
    expect(decideOutcome(null, 0, MAX, NOW, BASE, CAP).next).toBe("sent");
  });
  it("retryable ZaloApiError below ceiling → retry with backoff", () => {
    const rate = new ZaloApiError(-32, "rate limited", "zbs");   // category rate_limit, isRetryable=true
    const o = decideOutcome(rate, 1, MAX, NOW, BASE, CAP);
    expect(o.next).toBe("retry");
    expect(o.attempts).toBe(2);
    expect(o.nextAttemptAt!.getTime()).toBe(NOW + 120_000);
  });
  it("retryable but at ceiling → dead", () => {
    const rate = new ZaloApiError(-32, "rate limited", "zbs");
    expect(decideOutcome(rate, MAX, MAX, NOW, BASE, CAP).next).toBe("dead");
  });
  it("non-retryable ZaloApiError (payment -137) → dead on first failure", () => {
    const pay = new ZaloApiError(-137, "charge failed", "zbs"); // category payment, isRetryable=false
    expect(decideOutcome(pay, 0, MAX, NOW, BASE, CAP).next).toBe("dead");
  });
  it("non-Zalo throw (network) is treated as retryable/transient", () => {
    expect(decideOutcome(new Error("ECONNRESET"), 1, MAX, NOW, BASE, CAP).next).toBe("retry");
  });
  it("dead/retry outcomes persist a structured last_error (never flatten to a bare string)", () => {
    const pay = new ZaloApiError(-137, "charge failed", "zbs");
    const o = decideOutcome(pay, 0, MAX, NOW, BASE, CAP);
    expect(o.lastError).toMatchObject({ code: -137, category: "payment", retryable: false });
  });
});
```

- [ ] **Step 2 — run it, expect FAIL:** `cd backend && npx vitest run --project=unit tests/unit/delivery/worker-logic.test.ts`

- [ ] **Step 3 — implement `services/delivery/worker.ts` pure core + `deliver.ts`:**

```ts
// worker.ts
import { ZaloApiError } from "../../shared/zalo/errors";

export function computeBackoffMs(attempts: number, baseMs: number, capMs: number): number {
  const exp = baseMs * Math.pow(2, Math.max(0, attempts - 1));
  return Math.min(exp, capMs);
}

function toLastError(err: unknown): Record<string, unknown> {
  if (err instanceof ZaloApiError) {
    return { code: err.code, category: err.category, retryable: err.isRetryable, message: err.message };
  }
  return { code: null, category: "unknown", retryable: true, message: err instanceof Error ? err.message : String(err) };
}

export function decideOutcome(err: unknown | null, attempts: number, maxAttempts: number, nowMs: number, baseMs: number, capMs: number): OutboxOutcome {
  if (err === null) return { next: "sent", attempts, nextAttemptAt: null, lastError: null };
  const retryable = err instanceof ZaloApiError ? err.isRetryable : true; // non-Zalo throw = transient/infra
  const nextAttempts = attempts + 1;
  const lastError = toLastError(err);
  if (retryable && nextAttempts < maxAttempts) {
    return { next: "retry", attempts: nextAttempts, nextAttemptAt: new Date(nowMs + computeBackoffMs(nextAttempts, baseMs, capMs)), lastError };
  }
  return { next: "dead", attempts: nextAttempts, nextAttemptAt: null, lastError };
}
```

  `deliver.ts` — payload → the existing send helpers. `template` routes via the same UID-then-phone fallback the app already uses (extract `dispatch` from `templates.ts` into an exported `sendRegisteredTemplate(recipient, templateId, params)`, or call `sendTemplateByUid`/`sendTemplate` directly). `oa_text` → `sendText(zaloId, text)`:

```ts
import { sendText, sendTemplate, sendTemplateByUid } from "../../shared/zalo/send";
import type { OutboxPayload } from "../../shared/schema";
export const defaultDeliver: SendFn = async (payload) => {
  if (payload.kind === "oa_text") return sendText(payload.recipient.zaloId, payload.text);
  const { recipient, templateId, params } = payload;
  if (recipient.zaloId) {
    try { return await sendTemplateByUid(recipient.zaloId, templateId, params); }
    catch (err) {
      // UID delivery/permission failure → fall back to phone (mirrors templates.ts dispatch)
      const isFallback = err instanceof (await import("../../shared/zalo/errors")).ZaloApiError && (err.isDeliveryError || err.isPermissionError);
      if (isFallback && recipient.phone) return sendTemplate(recipient.phone, templateId, params);
      throw err;
    }
  }
  if (!recipient.phone) throw new Error("outbox payload has neither zaloId nor phone");
  return sendTemplate(recipient.phone, templateId, params);
};
```

  `runOutboxDrainOnce`: claim a batch → for each, `try { id = await deliver(payload); markSent } catch (err) { decideOutcome → markRetry | markDead }`. `sent`/`retry`/`dead` write via three small SQL helpers in `outbox.ts` (`markOutboxSent(id)`, `markOutboxRetry(id, attempts, nextAt, lastError)`, `markOutboxDead(id, attempts, lastError)` — the latter `RETURNING id, dedup_key, aggregate_type, aggregate_id` for the alert). Newly-dead rows are collected and passed to the dead-letter emailer (Step 6).

- [ ] **Step 4 — run unit test, expect PASS.**

- [ ] **Step 5 — failing integration test** (`tests/integration/delivery/worker-drain.test.ts`) — proves the claim SQL + full state transitions against `clinic_test` with an injected `SendFn` (no real Zalo):

```ts
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { query } from "../../../src/db/client";
import { ensureOutboxTable, enqueueOutbox } from "../../../src/shared/db/outbox";
import { runOutboxDrainOnce } from "../../../src/services/delivery/worker";
import { ZaloApiError } from "../../../src/shared/zalo/errors";
import type { OutboxEnqueue } from "../../../src/shared/schema";

const row = (dedup: string): OutboxEnqueue => ({ dedupKey: dedup, aggregateType: "workflow_event", aggregateId: "DT99W01", channel: "zbs", templateId: "563442", payload: { kind: "template", recipient: { phone: "0900000000", zaloId: null }, templateId: "563442", params: { id: "DT99W01" } } });

describe("runOutboxDrainOnce", () => {
  beforeAll(async () => { await ensureOutboxTable(); });
  afterEach(async () => { await query("DELETE FROM outbox_messages WHERE aggregate_id = 'DT99W01'"); });

  it("marks a delivered row 'sent'", async () => {
    await enqueueOutbox(row("workflow_event:DT99W01:ok"));
    const r = await runOutboxDrainOnce({ deliver: async () => "msgid-1" });
    expect(r.sent).toBe(1);
    const s = await query("SELECT status, sent_at FROM outbox_messages WHERE dedup_key = 'workflow_event:DT99W01:ok'");
    expect(s.rows[0].status).toBe("sent");
    expect(s.rows[0].sent_at).not.toBeNull();
  });

  it("backs off a retryable failure (status pending, attempts+1, next_attempt_at in the future)", async () => {
    await enqueueOutbox(row("workflow_event:DT99W01:retry"));
    await runOutboxDrainOnce({ deliver: async () => { throw new ZaloApiError(-32, "rate", "zbs"); } });
    const s = await query("SELECT status, attempts, next_attempt_at > now() AS future FROM outbox_messages WHERE dedup_key = 'workflow_event:DT99W01:retry'");
    expect(s.rows[0].status).toBe("pending");
    expect(s.rows[0].attempts).toBe(1);
    expect(s.rows[0].future).toBe(true);
  });

  it("dead-letters a non-retryable failure on first attempt", async () => {
    await enqueueOutbox(row("workflow_event:DT99W01:dead"));
    const r = await runOutboxDrainOnce({ deliver: async () => { throw new ZaloApiError(-137, "charge failed", "zbs"); } });
    expect(r.dead).toBe(1);
    const s = await query("SELECT status, last_error->>'category' AS cat FROM outbox_messages WHERE dedup_key = 'workflow_event:DT99W01:dead'");
    expect(s.rows[0].status).toBe("dead");
    expect(s.rows[0].cat).toBe("payment");
  });
});
```

- [ ] **Step 6 — implement drain + dead-letter alert.** Collect newly-`dead` rows this tick and email once via `sendAlertEmail` (reuse `services/healthcheck/notify.ts`) — a summary email listing dead `dedup_key`s + `last_error`. Because a row transitions to `dead` exactly once, this naturally sends at most one alert per row (no extra throttle needed); a mass dead-letter batches into one email per tick. Guard with try/catch so an email failure never crashes the worker (mirror `run.ts`). Run integration test → PASS.

- [ ] **Step 7 — register the worker + reaper in `scheduler.ts`.** The worker is a `setInterval` (high-frequency drainer) that logs but does **not** write a `scheduler_run_log` row per tick (≈5760/day would flood the log); the reaper is a `setInterval` too. Both wrap `runService` for crash-safety. Add `cron-outbox-worker` + `cron-outbox-reaper` to `JobName` (Invariant 8 — additive). Only the reaper writes a run-log row (it runs at 1-min cadence). Concretely, near the other `setInterval` in `startCronScheduler`:

```ts
import { runOutboxDrainOnce } from "../delivery/worker";
import { reapStaleOutboxClaims } from "../../shared/db/outbox";
import { config } from "../../shared/config";

// ── 7. outbox worker: drain the delivery queue ──────────────────────────────
setInterval(() => {
  const job: JobName = "cron-outbox-worker";
  if (!tryAcquire(job)) return;
  runService("cron:outbox-worker", async () => {
    const r = await runOutboxDrainOnce();
    if (r.sent + r.retried + r.dead > 0) logger.info(SVC, "outbox drain", r);
  }).finally(() => releaseJob(job));
}, config.outbox.workerIntervalMs);

// ── 8. outbox reaper: reset stale claims ────────────────────────────────────
setInterval(() => {
  const job: JobName = "cron-outbox-reaper";
  if (!tryAcquire(job)) return;
  const startedAt = new Date();
  runService("cron:outbox-reaper", async () => {
    const n = await reapStaleOutboxClaims(config.outbox.claimTtlMinutes);
    if (n > 0) logger.warn(SVC, "reaped stale outbox claims", { n });
  }).then((result) => {
    void insertSchedulerRun({ job_name: job, started_at: startedAt, finished_at: new Date(), ok: result.ok, duration_ms: result.durationMs, summary: null, error_msg: result.error ?? null });
  }).finally(() => releaseJob(job));
}, config.outbox.reaperIntervalMs);
```

- [ ] **Step 8 — add the `outbox-deadletter` health dimension** (task: "consider a health check dimension for dead-letter count"). Failing unit test first (`tests/unit/healthcheck/outbox-deadletter.test.ts`) for a pure `classifyOutboxDeadLetter(deadCount24h, threshold)` added to `report.ts`:

```ts
import { describe, it, expect } from "vitest";
import { classifyOutboxDeadLetter } from "../../../src/services/healthcheck/report";
describe("classifyOutboxDeadLetter", () => {
  it("ok when no dead rows", () => expect(classifyOutboxDeadLetter(0, 1).severity).toBe("ok"));
  it("down when dead rows reach the threshold", () => {
    const c = classifyOutboxDeadLetter(3, 1);
    expect(c.severity).toBe("down");
    expect(c.name).toBe("outbox-deadletter");
  });
});
```

  Then: add `outbox: { deadLetter24h: number }` to `HealthInput`, a `getOutboxDeadLetterCount24h()` collector in `probes.ts` (`SELECT count(*)::int FROM outbox_messages WHERE status='dead' AND created_at > now() - interval '24 hours'`, `.catch(() => 0)` in `collectHealthInput`), a `outboxDeadLetterDown` threshold (default `1`) in `DEFAULT_THRESHOLDS`, and push `classifyOutboxDeadLetter(input.outbox.deadLetter24h, t.outboxDeadLetterDown)` into `buildHealthReport`. Optional field (`input.outbox?.deadLetter24h ?? 0`) so existing report fixtures still compile. Run → PASS.

- [ ] **Step 9 — full verification + commit:**
  `cd backend && npx tsc --noEmit && npm test && npm run test:integration`
  Commit: `feat(delivery): outbox worker — SKIP LOCKED claim, backoff, dead-letter alert + health dimension`

---

### PR F3 — Cut producers over to enqueue-in-transaction

This is the behavior change — the largest test surface. The 3 workflow handlers and the booking route stop calling `shared/zalo/` inline and instead enqueue an `outbox_messages` row **in the same transaction as their state advance** (Invariant 7). The `notifications_enabled` gate stays exactly where it is (Invariant 6).

**Files:**
- Create: `backend/src/shared/zalo/outbox-envelope.ts` (build `OutboxPayload` + `dedup_key` from the params the handlers already compute — keeps `shared/zalo` free of `services` imports)
- Modify: `backend/src/services/workflows/handle-prescription-delivery.ts`
- Modify: `backend/src/services/workflows/handle-return-reminder.ts`
- Modify: `backend/src/services/workflows/handle-post-checkup.ts`
- Modify: `backend/src/shared/db/workflows.ts` (add `exec?: Queryable` to `markEventDone`)
- Modify: `backend/src/index-api.ts` (booking-confirm + admin-notify → enqueue in the appointment transaction)
- Create: `backend/tests/integration/workflows/producers-enqueue.test.ts`
- Create: `backend/tests/integration/delivery/booking-enqueue.test.ts`
- Create: `backend/tests/unit/workflows/envelope.test.ts`

**Interfaces consumed:** `enqueueOutbox`, `withTransaction`, `buildDedupKey`, `OutboxPayload` (F1).

**Producer cutover shape (all three handlers).** Replace the `zaloSend(...)` call + `markEventDone` with:

```ts
// after the gate + stale/date logic already computed `templateParams`, `templateType`, recipient:
const recipient = { phone: event.client_phone_normalized, zaloId: event.client_zalo_contact_id };
if (!recipient.phone && !recipient.zaloId) {
  await markEventFailed(event.id, "no recipient (phone/zaloId)");   // preserves today's "no phone → failed"
  return;
}
const payload = buildTemplatePayload(recipient, templateType, templateParams); // shared/zalo/outbox-envelope.ts
await withTransaction(async (c) => {
  await markEventDone(event.id, c);                                  // 'done' = intent durably captured
  await enqueueOutbox({
    dedupKey: buildDedupKey("workflow_event", event.prescription_code, event.event_type),
    aggregateType: "workflow_event", aggregateId: event.prescription_code,
    channel: recipient.zaloId ? "oa" : "zbs",
    templateId: payload.templateId, payload,
  }, c);
});
sendSucceeded = true;   // gate the existing post-send next-stage scheduling
```

The `notifications_enabled` check stays first, unchanged: off → `markEventSkipped(event.id)` and `return` (no outbox row). The stale-guard, fallback-date, and `next_exam_date` logic are untouched. The `recordSendFailure`/`markEventForRetry` send-retry path is **removed from the handlers** (Invariant 1 — no event-level retry stack); the `try/catch` now only guards the enqueue transaction, and a thrown enqueue failure marks the event `failed` (the reconciler re-drives it in F4) — it never re-sends inline.

**TDD steps:**

- [ ] **Step 1 — failing unit test for the envelope builder** (`tests/unit/workflows/envelope.test.ts`), keeping `shared/zalo/outbox-envelope.ts` a pure function (no DB, no `services` import):

```ts
import { describe, it, expect } from "vitest";
import { buildTemplatePayload } from "../../../src/shared/zalo/outbox-envelope";

describe("buildTemplatePayload", () => {
  it("maps examConfirm params to a template payload with the registered id", () => {
    const p = buildTemplatePayload({ phone: "0900000000", zaloId: null }, "examConfirm", { customer_name: "A", id: "DT1", doctor_name: "BS", next_date: "01/03/2026" });
    expect(p.kind).toBe("template");
    expect(p.templateId).toBe("563442");
    expect(p.params.next_date).toBe("01/03/2026");
  });
  it("coerces every param value to a string (ZBS params are strings)", () => {
    const p = buildTemplatePayload({ phone: "x", zaloId: null }, "examConfirm", { id: "DT1" });
    expect(typeof p.params.id).toBe("string");
  });
});
```

  Run → FAIL, implement `buildTemplatePayload` (looks up `TEMPLATE_ID[templateType]`, coerces params to strings, returns the `template` `OutboxPayload`), run → PASS.

- [ ] **Step 2 — add the `exec?` seam to `markEventDone`** in `shared/db/workflows.ts`:

```ts
export async function markEventDone(eventId: string, exec: Queryable = { query }): Promise<void> {
  await exec.query("UPDATE patient_workflow_events SET status = 'done', executed_at = NOW() WHERE id = $1", [eventId]);
}
```

- [ ] **Step 3 — failing integration test for the workflow producers** (`tests/integration/workflows/producers-enqueue.test.ts`, `workflows` project). Seed a `BN99…`/`DT99…` patient+prescription+workflow+event (reuse the existing workflow test seed helpers under `tests/setup`), then assert:

```ts
// (1) notifications ON → handler enqueues one outbox row + event goes 'done', in one txn
it("prescription_delivery enqueues an outbox row and marks the event done", async () => {
  await setNotifications(true);
  await handlePrescriptionDelivery(seededEvent);
  const ob = await query("SELECT status, channel, template_id, payload->>'kind' AS kind FROM outbox_messages WHERE dedup_key = $1", [`workflow_event:${seededEvent.prescription_code}:prescription_delivery`]);
  expect(ob.rows).toHaveLength(1);
  expect(ob.rows[0].status).toBe("pending");
  expect(ob.rows[0].kind).toBe("template");
  const ev = await query("SELECT status FROM patient_workflow_events WHERE id = $1", [seededEvent.id]);
  expect(ev.rows[0].status).toBe("done");
});

// (2) notifications OFF → event 'skipped', NO outbox row (Invariant 6 — gate stays effective)
it("does not enqueue when notifications are off; event is skipped", async () => {
  await setNotifications(false);
  await handlePrescriptionDelivery(seededEvent);
  const ob = await query("SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = $1", [`workflow_event:${seededEvent.prescription_code}:prescription_delivery`]);
  expect(ob.rows[0].n).toBe(0);
  const ev = await query("SELECT status FROM patient_workflow_events WHERE id = $1", [seededEvent.id]);
  expect(ev.rows[0].status).toBe("skipped");
});

// (3) no recipient → event 'failed', NO outbox row (preserves today's "no phone → failed")
it("fails the event when the patient has no phone and no zaloId", async () => { /* seed client with null phone + null zalo_contact_id */ });

// (4) re-drive is idempotent — running the handler twice enqueues exactly one row (dedup_key)
it("re-running the handler does not enqueue a duplicate", async () => { /* run twice; assert count = 1 */ });
```

  Run → FAIL.

- [ ] **Step 4 — cut over the three handlers** per the "Producer cutover shape" above. Remove the `zaloSend` param usage on the send path (the `ZaloSendFn` injection seam is no longer needed for delivery — tests now assert on the outbox row, not a mock send). Keep the post-`done` next-stage scheduling block gated on `sendSucceeded`. Run the workflows test → PASS:
  `cd backend && npm run test:workflows`

- [ ] **Step 5 — failing integration test for the booking producer** (`tests/integration/delivery/booking-enqueue.test.ts`). Extract the booking side-effects from the post-`201` `void…catch` into a testable `enqueueBookingConfirm(client, appt)` that runs **inside the appointment insert transaction**. Assert the appointment row and BOTH outbox rows (patient `scheduleConfirm` template + `admin_notify` `oa_text`) are written atomically, and that a forced rollback leaves none:

```ts
it("enqueues schedule-confirm + admin-notify in the appointment transaction", async () => {
  const apptId = await insertAppointmentWithConfirm(sampleBooking);   // the refactored path
  const confirm = await query("SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = $1", [`appointment:${apptId}:confirm`]);
  const admin   = await query("SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = $1", [`admin_notify:${apptId}:new`]);
  expect(confirm.rows[0].n).toBe(1);
  expect(admin.rows[0].n).toBe(1);
});
```

- [ ] **Step 6 — cut over `index-api.ts`.** Wrap the existing `WITH next_id … INSERT … miniapp_appointments … RETURNING` in `withTransaction`, and inside the same transaction `enqueueOutbox` the `scheduleConfirm` template row (`aggregate_type='appointment'`, `dedup_key = appointment:{id}:confirm`, params = the `customer_name`/`booking_date`/`booking_time`/`confirmation_id` already computed) and the admin-notify row (`aggregate_type='admin_notify'`, `dedup_key = admin_notify:{id}:new`, an `oa_text` payload). Respond `201` **after** the commit. Delete the two post-`201` `void sendScheduleConfirm(...).catch()` / `void notifyAdminsOfNewSchedule(...)` blocks (REQ-1/REQ-2 fix). Note: `index-api.ts` importing `shared/db/outbox` is allowed (shared, not `services/scheduler` or `services/workflows`). Run → PASS.

- [ ] **Step 7 — full verification + commit:**
  `cd backend && npx tsc --noEmit && npm test && npm run test:workflows && npm run test:integration`
  Commit: `feat(producers): enqueue outbox in-transaction from workflow handlers + booking route`

---

### PR F4 — Reconciler + reconcile_watermark (watermark = deploy timestamp)

Derives missing `prescription_delivery` events from persisted DB state, bounded by a watermark seeded to the deploy timestamp so the **first pass cannot backfill every historical prescription** (the mass-mis-notification incident this design corrects). Also re-drives recently-`failed` events. Runs every 30 min.

**Files:**
- Create: `backend/src/shared/db/workflow-state.ts` (`ensureReconcileWatermarkTable`, `readWatermark`, `writeWatermark`)
- Create: `backend/src/services/delivery/reconciler.ts` (`runReconcilePass`)
- Create: `backend/tests/unit/delivery/reconciler-window.test.ts` (pure candidate/window math)
- Create: `backend/tests/integration/delivery/reconciler.test.ts`
- Modify: `backend/src/db/schema.sql` (`workflow_state` DDL + version bump)
- Modify: `backend/src/shared/schema.ts` (add `cron-reconciler` to `JobName`)
- Modify: `backend/src/shared/config.ts` (add `config.reconciler`)
- Modify: `backend/src/services/scheduler/scheduler.ts` (register `cron-reconciler`)
- Modify: `backend/src/index-scheduler.ts` (wire `ensureReconcileWatermarkTable` at boot — Invariant 9)

**Interfaces consumed:** `createWorkflowEvent`, `upsertPatientWorkflow`, `getPendingEvents`, `handlePrescriptionDelivery` (F3-cut-over), `enqueueOutbox` indirectly (the handler does it).

**Interfaces produced:**

```ts
// shared/db/workflow-state.ts
export function ensureReconcileWatermarkTable(): Promise<void>;
/** Read the watermark; if absent, seed it to `nowMs` (deploy timestamp) and return that.
 *  Seeding-on-first-read is what makes the first pass a no-op for history. */
export function readOrSeedWatermark(nowMs: number): Promise<Date>;
export function writeWatermark(at: Date): Promise<void>;

// services/delivery/reconciler.ts
export function runReconcilePass(now?: Date): Promise<{ backfilled: number; reDriven: number; watermarkAdvancedTo: Date }>;
```

**Reconcile SQL (candidates = prescriptions at/after the watermark with no delivery event).** Bound by the prescription's creation time (the detection-time analog of the design's `exam_date` bound); the watermark=`now()` seed excludes all history regardless:

```sql
SELECT vp.prescription_code, vp.patient_code, vp.client_id_via_patient, vp.next_exam_date_at
  FROM vietmis_prescriptions vp
  JOIN vietmis_patients vpa ON vpa.patient_code = vp.patient_code
 WHERE COALESCE(vp.created_at, vp.first_synced_at) >= $1        -- $1 = watermark
   AND vpa.client_id IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM patient_workflows pw
       JOIN patient_workflow_events pwe ON pwe.workflow_id = pw.id
      WHERE pw.patient_code = vp.patient_code
        AND pwe.prescription_code = vp.prescription_code
        AND pwe.event_type = 'prescription_delivery'
   )
 ORDER BY vp.created_at NULLS LAST
 LIMIT $2;                                                       -- $2 = config.reconciler.batchLimit
```

For each candidate: `upsertPatientWorkflow` → `createWorkflowEvent(prescription_delivery, scheduledAt = now())` → fire it via the existing `getPendingEvents(...limit:1)` + `handlePrescriptionDelivery(created)` path (identical to `incremental-prescription-refresh.ts:defaultProcessDeliveryWorkflow`). After the batch, advance the watermark to `passStart − config.reconciler.safetyLapMs` (a lap so in-flight upserts at the boundary aren't skipped). Then re-drive recent `failed` events (bounded lookback so ancient failures aren't resurrected):

```sql
UPDATE patient_workflow_events
   SET status = 'pending', executed_at = NULL
 WHERE status = 'failed'
   AND created_at >= now() - make_interval(days => $1);         -- $1 = config.reconciler.failedLookbackDays
```

**TDD steps:**

- [ ] **Step 1 — failing unit test for the pure window math** (`tests/unit/delivery/reconciler-window.test.ts`). Extract `nextWatermark(passStartMs, safetyLapMs)` into `reconciler.ts`:

```ts
import { describe, it, expect } from "vitest";
import { nextWatermark } from "../../../src/services/delivery/reconciler";
it("advances to passStart minus one safety lap", () => {
  expect(nextWatermark(1_000_000, 30 * 60_000).getTime()).toBe(1_000_000 - 30 * 60_000);
});
```
  Run → FAIL, implement, run → PASS.

- [ ] **Step 2 — add `workflow_state` DDL to `schema.sql`** (section 8d), bump `schema_version` to `0.21.0`:

```sql
-- ── 8d. Workflow State (key-value singletons — System 3) ──────────────────────
-- Holds the reconcile_watermark: the reconciler only backfills prescription_delivery
-- events for prescriptions created at/after this timestamp. Seeded to the DEPLOY
-- timestamp on first read (shared/db/workflow-state.ts) so the first reconcile pass
-- is a no-op for every historical prescription — the guard against a day-one mass
-- notification. Also self-created on scheduler startup (ensureReconcileWatermarkTable).
CREATE TABLE IF NOT EXISTS workflow_state (
  key        TEXT         PRIMARY KEY,   -- e.g. 'reconcile_watermark'
  value      JSONB        NOT NULL,      -- { "at": "<ISO timestamp>" }
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);
```

- [ ] **Step 3 — implement `shared/db/workflow-state.ts`.** `readOrSeedWatermark(nowMs)` does an atomic seed-if-absent so two boots can't double-seed:

```ts
export async function readOrSeedWatermark(nowMs: number): Promise<Date> {
  const iso = new Date(nowMs).toISOString();
  await query(
    `INSERT INTO workflow_state (key, value)
     VALUES ('reconcile_watermark', jsonb_build_object('at', $1::text))
     ON CONFLICT (key) DO NOTHING`,
    [iso],
  );
  const res = await query<{ at: string }>(`SELECT value->>'at' AS at FROM workflow_state WHERE key = 'reconcile_watermark'`);
  return new Date(res.rows[0]!.at);
}
```

- [ ] **Step 4 — failing integration test** (`tests/integration/delivery/reconciler.test.ts`) — the critical "no historical spam" guard plus the backfill guarantee:

```ts
it("first pass does NOT backfill a historical prescription (watermark = deploy time)", async () => {
  await query("DELETE FROM workflow_state WHERE key = 'reconcile_watermark'"); // fresh deploy
  await seedPrescription({ code: "DT99OLD01", createdAt: "2025-01-01", withDeliveryEvent: false });
  const r = await runReconcilePass(new Date());   // seeds watermark = now()
  expect(r.backfilled).toBe(0);                   // the 2025 prescription is < watermark → untouched
  const ob = await query("SELECT count(*)::int AS n FROM outbox_messages WHERE aggregate_id = 'DT99OLD01'");
  expect(ob.rows[0].n).toBe(0);                   // no notification enqueued for history
});

it("backfills a missing delivery event for a NEW prescription after the watermark", async () => {
  const t0 = new Date();
  await seedWorkflowWatermark(t0);
  await setNotifications(true);
  await seedPrescription({ code: "DT99NEW01", createdAt: new Date(t0.getTime() + 60_000), withDeliveryEvent: false, withClient: true });
  const r = await runReconcilePass(new Date(t0.getTime() + 5 * 60_000));
  expect(r.backfilled).toBe(1);
  const ev = await query("SELECT count(*)::int AS n FROM patient_workflow_events WHERE prescription_code = 'DT99NEW01' AND event_type='prescription_delivery'");
  expect(ev.rows[0].n).toBe(1);                   // event created …
  const ob = await query("SELECT count(*)::int AS n FROM outbox_messages WHERE aggregate_id = 'DT99NEW01'");
  expect(ob.rows[0].n).toBe(1);                   // … and the delivery enqueued (via the F3 handler)
});

it("re-drives a recently-failed event back to pending", async () => {
  await seedFailedEvent({ code: "DT99FAIL01", createdAt: new Date() });
  await runReconcilePass(new Date());
  const ev = await query("SELECT status FROM patient_workflow_events WHERE prescription_code = 'DT99FAIL01'");
  expect(ev.rows[0].status).toBe("pending");
});
```

- [ ] **Step 5 — implement `runReconcilePass`** per the SQL above + `config.reconciler` (`batchLimit` default 200, `safetyLapMs` default `30*60_000`, `failedLookbackDays` default 7). Run integration test → PASS.

- [ ] **Step 6 — register `cron-reconciler` (every 30 min) in `scheduler.ts`** (a lightweight `tryAcquire` job that wraps `runService` + `insertSchedulerRun`, mirroring reminder-check), add `cron-reconciler` to `JobName`, and wire `ensureReconcileWatermarkTable` in the `index-scheduler.ts` boot IIFE (non-fatal, alongside `ensureOutboxTable`).

- [ ] **Step 7 — full verification + commit:**
  `cd backend && npx tsc --noEmit && npm test && npm run test:integration`
  Commit: `feat(reconciler): watermark-bounded delivery-event reconciler (no historical spam)`

---

### PR F5 — Tags-rebuild job (`clients.tags` derived from events)

`clients.tags` is documented as a "derived cache from patient_workflows" but nothing populates it from events today (`db-sync/clients.ts` explicitly never touches it). This PR adds a deterministic, rebuildable derivation + a daily job. Because tags are a non-authoritative cache with no current consumer, the bar is deterministic + rebuildable + tested.

**Files:**
- Create: `backend/src/services/delivery/tags-rebuild.ts` (`deriveTags` pure + `rebuildAllClientTags`)
- Create: `backend/tests/unit/delivery/derive-tags.test.ts`
- Create: `backend/tests/integration/delivery/tags-rebuild.test.ts`
- Modify: `backend/src/shared/schema.ts` (add `cron-tags-rebuild` to `JobName`)
- Modify: `backend/src/services/scheduler/scheduler.ts` (register `cron-tags-rebuild`, daily 03:00 VN)

**Tag vocabulary (derived from the newest prescription cycle per patient):**
- `cycle:active` — the newest cycle has a `pending`/`running` event.
- `cycle:complete` — the newest cycle's `post_checkup` is `done`.
- `stage:prescription_delivery|return_reminder|post_checkup` — the furthest-progressed `done` stage in the newest cycle.
- `send:failed` — any event in the newest cycle is `failed`.
- `muted` — the newest cycle's newest event is `skipped`.

**Interfaces produced:**

```ts
// services/delivery/tags-rebuild.ts
export interface CycleEventState { eventType: string; status: WorkflowEventStatus; }
export function deriveTags(newestCycleEvents: CycleEventState[]): string[];   // pure, sorted, deduped
export function rebuildAllClientTags(): Promise<{ updated: number }>;
```

**TDD steps:**

- [ ] **Step 1 — failing unit test** (`tests/unit/delivery/derive-tags.test.ts`):

```ts
import { describe, it, expect } from "vitest";
import { deriveTags } from "../../../src/services/delivery/tags-rebuild";
it("active cycle with a done delivery", () => {
  expect(deriveTags([{ eventType: "prescription_delivery", status: "done" }, { eventType: "return_reminder", status: "pending" }]))
    .toEqual(["cycle:active", "stage:prescription_delivery"]);
});
it("completed cycle", () => {
  expect(deriveTags([{ eventType: "post_checkup", status: "done" }])).toEqual(["cycle:complete", "stage:post_checkup"]);
});
it("failed send is flagged", () => {
  expect(deriveTags([{ eventType: "prescription_delivery", status: "failed" }])).toContain("send:failed");
});
it("muted when newest event is skipped", () => {
  expect(deriveTags([{ eventType: "prescription_delivery", status: "skipped" }])).toContain("muted");
});
it("empty cycle → no tags", () => { expect(deriveTags([])).toEqual([]); });
```
  Run → FAIL, implement `deriveTags` (pure, deterministic, sorted+deduped output), run → PASS.

- [ ] **Step 2 — failing integration test** (`tests/integration/delivery/tags-rebuild.test.ts`) — seed a client + workflow + newest-cycle events, run `rebuildAllClientTags`, assert `clients.tags`:

```ts
it("writes derived tags onto the client row from the newest cycle's events", async () => {
  await seedClientWithCycle("BN99TAG01", "DT99TAG02", [
    { eventType: "prescription_delivery", status: "done" },
    { eventType: "return_reminder", status: "pending" },
  ]);
  const r = await rebuildAllClientTags();
  expect(r.updated).toBeGreaterThanOrEqual(1);
  const c = await query("SELECT tags FROM clients WHERE patient_code = 'BN99TAG01'");
  expect(c.rows[0].tags).toEqual(["cycle:active", "stage:prescription_delivery"]);
});
```

- [ ] **Step 3 — implement `rebuildAllClientTags`.** One query selects, per client, the newest prescription cycle's events (newest `prescription_code` by `created_at`), aggregated to a `CycleEventState[]`; `deriveTags` computes the array; a single `UPDATE clients SET tags = $2, updated_at = now() WHERE id = $1` per client (or a set-based `UPDATE … FROM (…)`). Run integration test → PASS.

- [ ] **Step 4 — register `cron-tags-rebuild` (daily 03:00 VN = `0 20 * * *` UTC) in `scheduler.ts`** (lightweight `tryAcquire` job, `runService` + `insertSchedulerRun`), add `cron-tags-rebuild` to `JobName`.

- [ ] **Step 5 — full verification + commit:**
  `cd backend && npx tsc --noEmit && npm test && npm run test:integration`
  Commit: `feat(tags): rebuild clients.tags from patient_workflow_events (daily)`

---

### PR F6 — Recovery runbook section (doc-only, written at execution time)

> **This is the only PR that edits a non-plan file, and it happens at EXECUTION time, not now.** In this plan the section below specifies exactly what F6 must append to `docs/operations/runbook.md`. Do not write it during planning.

**File:** Modify `backend/../docs/operations/runbook.md` — append a new top-level section **"C. Recovery after extended downtime (box died for N days)"** after the existing "After any incident" section. It must contain, in this order:

1. **What runs, in what order, on restart** — a numbered ordered list matching the actual boot + cron sequence, each step with the query to confirm it happened:
   1. **Startup stale-job recovery** (`checkAndRecoverOnStartup`, `scheduler.ts`) re-fires `cron-incremental-prescription-refresh`, `cron-zalo-token-refresh`, `cron-daily-maintenance` if stale. Confirm: `SELECT job_name, MAX(started_at) FROM scheduler_run_log GROUP BY 1`.
   2. **Incremental crawl catch-up** — the activity gate + deep page budget (`maxPages:100`) pulls every new prescription created during the outage and (via the F3 handler) enqueues its delivery. Confirm: `SELECT max(first_synced_at) FROM vietmis_prescriptions`.
   3. **Reconciler** (`cron-reconciler`, 30 min) derives any `prescription_delivery` event the crawl missed (crash between upsert and event-create), bounded by `reconcile_watermark` — **state explicitly that the watermark prevents re-notifying prescriptions predating the last watermark advance**, so a long outage does not spam historical patients. Confirm: `SELECT value FROM workflow_state WHERE key='reconcile_watermark'` and `SELECT count(*) FROM patient_workflow_events WHERE status='pending'`.
   4. **Outbox reaper** (`cron-outbox-reaper`, 1 min) resets any row stranded in `claimed` by a mid-send crash → `pending`. Confirm: `SELECT count(*) FROM outbox_messages WHERE status='claimed' AND claimed_at < now() - interval '10 minutes'` should trend to 0.
   5. **Outbox worker** (`cron-outbox-worker`, 15 s) drains `pending` with backoff, marks `sent`, dead-letters the unsendable and emails. Confirm: `SELECT status, count(*) FROM outbox_messages GROUP BY 1`.
2. **What to check** — the "is the backlog draining?" queries: `pending` count falling over successive minutes; `dead` count + `last_error` categories (`SELECT last_error->>'category', count(*) FROM outbox_messages WHERE status='dead' GROUP BY 1`); the `outbox-deadletter` health dimension on `/health/report`.
3. **The ordering dependency** — one sentence: crawl must land the prescriptions **before** the reconciler can derive their events, which must exist **before** the worker can deliver; a `pending` outbox backlog with a healthy worker is normal drain, not a fault.
4. **The at-least-once caveat** — a crash in the worker's send→commit window can re-send a message the patient already received (documented at-least-once, not exactly-once); after a big recovery, a small number of duplicate notifications is expected, not a bug. Cross-link the existing `zalo-delivery` row + `delivery-and-outbox.md` "Delivery semantics".
5. **Follow-up note** — record that `v_daily_messages` / the `notify-activity` + `zalo-delivery` health dimensions still read `patient_workflow_events.status` (which post-cutover means *enqueued*), and the authoritative "sent" signal is `zalo_messages` + outbox `sent`; re-pointing them is a tracked follow-up.

**Steps (execution time):**
- [ ] Append section C with the five subsections above; verify every query runs against the live schema; cross-link `verification.md`, `troubleshooting.md`, `delivery-and-outbox.md`.
- [ ] Commit: `docs(runbook): recovery-after-downtime — crawl → reconciler → reaper → outbox drain`

---

## Self-review

- **Every invariant (1–9) maps to a concrete step** — see the "Invariant → step map" table: 1→F1 DDL + F3 handler retire; 2→F1 `dedup_key UNIQUE` + delivery note + F2 `sent` short-circuit; 3→F1 `reapStaleOutboxClaims` + F2 reaper cron; 4→F2 claim SQL + `computeBackoffMs`/`decideOutcome` + dead-letter email; 5→F4 `readOrSeedWatermark` + "no historical spam" test; 6→F3 gate-before-enqueue + skip test; 7→F1 `withTransaction`/`enqueueOutbox` + F3 wraps advance+enqueue; 8→F2/F4/F5 additive `JobName`s; 9→F1 `ensureOutboxTable` + F4 `ensureReconcileWatermarkTable`, both in `index-scheduler.ts`.
- **Type names are consistent forward** — `OutboxStatus`/`OutboxMessage`/`OutboxPayload`/`OutboxEnqueue`/`Queryable` defined in F1; `SendFn`/`OutboxOutcome` in F2; consumed verbatim by F3–F5. No renames.
- **No placeholder steps** — every DDL block (`outbox_messages`, `workflow_state`), the claim SQL (`FOR UPDATE SKIP LOCKED`), the reaper `UPDATE`, the backoff formula, the reconcile candidate `SELECT`, and the tag derivation are shown in full; each PR gives real failing-test code, the exact `vitest`/`tsc` commands, and the commit message.
- **Design-doc contradictions resolved** (see "Scope boundaries"): (a) "one reaper, both tables" → outbox reaper only in these PRs, event-claim work explicitly deferred; (b) mute semantics → OFF means event `skipped` + no outbox row (matches today, gate stays producer-side); (c) `AppError` taxonomy absent in code → worker consumes `ZaloApiError.isRetryable` and stores a structured `last_error`; (d) post-cutover `done`=enqueued → existing send-truth health dimensions left as a volume-appropriate proxy with the new `outbox-deadletter` dimension as the real failure signal, full re-point deferred to an F6 follow-up note.
- **Each PR ends green** — every PR's final step runs `tsc --noEmit && npm test` plus its matching `test:*` project, and touches only additive schema/`JobName`/config so a partially-landed sequence never breaks a prior green.

---

## Security review amendments (2026-07-22)

A security review of the F2 delivery worker found the send happened **before** the durable
`sent` write, with no idempotency token to Zalo and no local sent-ledger dedup — so a
crash/restart/slow-Zalo in the send→mark window re-sent real patient messages. The review
also surfaced requirements that **F3/F4/F6 builders MUST inherit**. This section is
normative: treat each bullet as an acceptance requirement on the named PR.

### Already implemented on `feat/outbox-f2` (PR #20 — this amendment's PR)

These three fixes shipped with the F2 hardening and downstream PRs must not regress them:

- **CRIT-2 — per-row send timeout + claim-lease invariant + fenced marks.**
  `config.zalo.sendTimeoutMs` (default 20000) bounds the total wall-clock of one row's
  `deliver()` via `withDeliveryTimeout` (a timeout is a retryable failure, never `sent`).
  The invariant `batchSize × sendTimeoutMs + margin(30000) < claimTtlMinutes×60000` **with
  ≥30% headroom** is asserted at scheduler startup (`assertClaimLeaseInvariant`, throws a
  clear config error) and unit-tested against the real config. Shipped defaults:
  `20 × 20000 + 30000 = 430000ms < 600000ms` lease, 33% headroom. Every terminal mark
  (`markOutboxSent`/`markOutboxRetry`/`markOutboxDead`) fences on `AND status = 'claimed'`
  and reports whether a row was updated; a 0-row match logs "claim lost to reaper" and does
  **not** count as sent.
- **CRIT-1 — stable dedup_key threaded to Zalo as the idempotency token.** The ZBS
  `tracking_id` is now the row's `dedup_key` (was `clinic_${Date.now()}`), threaded
  `deliver(payload, dedupKey)` → `sendTemplate`. **Zalo-side dedup on `tracking_id` is
  UNVERIFIED** — the guarantee is **at-least-once** until a prod trial confirms it. The OA
  paths (`sendText`, `sendTemplateByUid`) do **not** add an unverified tracking field to the
  request body; their guard is the local sent-ledger (below).
- **RISK-3 — sent-ledger dedup on `zalo_messages`.** New `dedup_key TEXT` column
  (`ALTER ... ADD COLUMN IF NOT EXISTS` in `schema.sql` §7b **and** `ensureZaloMessagesDedupKey`,
  wired at every entrypoint boot) + partial unique index `zm_dedup_key_uidx (dedup_key)
  WHERE dedup_key IS NOT NULL`. The worker **skips-before-send** if the ledger already has
  the key (marks the outbox row `sent`, no network call), and the outbox-driven `logMessage`
  INSERT is `ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING` so a racing
  double-send cannot double-insert. Net: a re-drive of an already-sent `dedup_key` does NO
  second Zalo send and writes NO second `zalo_messages` row (integration-tested).

### F3 requirements (producer cutover) — MUST implement

- **Gate at send, selectively by `aggregate_type`.** The worker (or send path) MUST
  re-check `notifications_enabled` **at drain time** and suppress `workflow_event` sends
  when OFF (mark the row `skipped`), while **NOT** suppressing `appointment`
  (booking-confirm) or `admin_notify`. OFF must stop the **backlog drain** for gated message
  types, not merely new enqueues — a gate checked only producer-side leaves a queued
  `workflow_event` backlog that drains the moment the worker runs. Document exactly which
  message types the gate covers.
- **Booking `dedup_key` from the persisted `RETURNING id`.** Build the booking-confirm
  `dedup_key` from the post-upsert appointment id (`type:appointment_id:confirm`), **never**
  a per-request UUID. Test: the same user + same day rebooked twice produces **exactly one**
  `appointment:*:confirm` outbox row.
- **`admin_notify` fan-out = one outbox row per active admin uid.** Each active admin uid
  gets its own row with `dedup_key = admin_notify:{id}:{uid}`; packed/multi-part safe. Test
  with 2 active admins → 2 rows, each idempotent on re-enqueue.

### F4 requirements (reconciler + retention) — MUST implement

- **The reconciler's real idempotency backstop is `outbox_messages.dedup_key UNIQUE`** —
  NOT the watermark and NOT event-existence. The watermark bounds *how far back* it looks;
  the UNIQUE constraint is what makes a rebuilt delivery intent a no-op if it was already
  enqueued/sent.
- **Retention hard constraint.** `outbox_messages` (and `patient_workflow_events`) retention
  MUST exceed the reconciler's re-examination window = `safetyLapMs` + reconciler cadence +
  `failedLookbackDays`. If a prune deletes an outbox row (or event) still inside that window,
  the reconciler will re-derive the intent and **resurrect an already-sent delivery**
  (duplicate patient message). When F4 lands, add this as an explicit constraint to
  `docs/operations/data-retention.md` (retention floor ≥ re-examination window, with the
  concrete numbers).

### F6 requirements (runbook) — MUST document

- **Dead outbox rows are terminal, NOT auto-redriven.** The reconciler's event-existence
  check masks a `dead` row (the event already exists), so nothing re-drives it. The operator
  MUST act on the dead-letter email (fix token/billing/template, then re-enqueue or resolve
  at source). The runbook must say so.
- **Replicas MUST stay 1.** The Zalo refresh_token is single-use, the reconciler has a
  candidate race, and dead-letter email dedup all assume a single writer. The in-process job
  mutex (`tryAcquire`) does **not** cross containers — a second replica would double-send and
  double-alert. Written down here so no future scaling change silently breaks it.

### DB-as-source-of-truth delivery checklist (paste verbatim; future features inherit)

1. Idempotent enqueue (ON CONFLICT (dedup_key) DO NOTHING; re-enqueue is a no-op).
2. Deterministic dedup_key: type:aggregate_id:stage from persisted identifiers (post-upsert RETURNING id, never per-request UUID); no timestamp/attempt/random; all producers AND reconciler build the SAME key.
3. Side-effect after commit, dedup on send: never send before success is durably committable in the same claim; thread the stable dedup_key to the provider as an idempotency token AND check a local sent-ledger (by dedup_key) before sending; honest default = at-least-once until provider dedup verified.
4. Claim-lease > worst-case side-effect time: explicit per-call timeout T; assert batchSize × T + margin < claimTtl.
5. Fenced mark: sent/retry/dead writes fence on claim ownership (WHERE status='claimed' or a claim token/generation).
6. Sent-ledger idempotent + correlated: the "we sent this" table has a dedup_key/intent_id UNIQUE so resend can't double-insert and the worker can skip-before-send.
7. Reconciler checks sent-state, not just event-existence; bound by watermark AND document retention > re-examination window.
8. Gate before enqueue AND decide gate-at-send (selective by aggregate_type); document which messages the gate covers.
9. Single-writer assumptions written down (replicas=1: token single-use, reconciler race, dead-letter email dedup); in-process mutex does not cross containers.
10. Dead = alert + manual; a health dimension + alert surfaces terminal rows and the runbook says so.
