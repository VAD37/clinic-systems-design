---
name: design-readme
description: Official target architecture for clinic-backend — the systems, their domains, jobs, data-flow contracts, and stacks that deliver reliable automated patient communication. Canonical source for shared contracts; index to per-system reference docs.
---

# clinic-backend — Target System Design

> Status: TARGET-DESIGN (design of record, not current state)

**Status:** design of record. **Approach:** evolution to target state, not a rewrite.
**Companion:** [`../dev/audit.md`](../dev/audit.md) (defects this design removes) ·
[`../dev/system-design-review.md`](../dev/system-design-review.md) (why).

> This is the official architecture. It describes the system as it *should* be — eight
> bounded systems with explicit contracts between them. Most of it already exists in some
> form (see the audit); the design names the target shape and the contracts that make the
> whole reliable. **Migration is incremental** (§7) — the live clinic keeps running.

---

## 1. Vision & goals

Phong Kham Co Xuong Khop (a Vietnamese musculoskeletal clinic) runs its records in
**vietmis.vn**. Patients reach the clinic through **Zalo**. The backend's job is to turn
that clinic data into **reliable, automated, nurse-controlled patient communication**, plus
a **public mini-app** for self-service booking.

**Product goals (the "original vision"):**

1. **Never miss a patient message.** Every prescription notification, return reminder, and
   post-checkup follow-up that *should* go out, *does* — **at least once**, with layered
   dedup making a duplicate rare (never guaranteed-impossible; see
   [`delivery-and-outbox.md`](delivery-and-outbox.md)) — or is visibly flagged if it can't.
2. **Never lose a booking.** A patient who books through the mini app always lands in the
   system, even when upstream identity/verification is degraded.
3. **Nurses stay in control.** A single, live switch mutes all outbound messages; work-hours
   and clinic config are editable without a deploy.
4. **Operators are never blind.** Any real fault (crawler wedged, sends failing, token
   expiring, DB down) is *recorded loudly* and surfaced — a green board means "checked and
   healthy," never "couldn't check."
5. **Reproducible & single-node-cheap.** One small VM. Everything through the repo
   (GitHub-pull deploy). No infrastructure heavier than the problem (single clinic, low
   volume — **the data is not intensive**).

**Non-goals:** horizontal scale, multi-region, streaming brokers, medical-advice automation.

---

## 2. Design principles (cross-cutting, binding on every system)

1. **Fail-open on the request path, fail-loud on the record.** Keep serving the user when a
   dependency is degraded (bookings must land) — but *always* increment a failure metric,
   emit a structured error event, and (for outbound work) persist a retryable intent
   **before** swallowing the fault. "Handled" must never mean "forgotten." This single
   principle fixes the whole `catch{return null}` / `void…catch(log)` class.
2. **Types are contracts; parse at every boundary.** External data (DOM, Zalo, NocoDB, XHR,
   DB JSONB, request bodies) is `unknown` until a `parse*` function validates it. No `as` on
   external data. Identifiers are **branded**, not bare strings.
3. **At-least-once delivery via a transactional outbox.** No outbound side-effect is
   fire-and-forget. Intent is written in the same transaction as the state change; a durable
   worker delivers with idempotency + bounded backoff.
4. **Derive state, don't infer it from timing.** What must happen next is a function of
   *persisted state* (a reconciler over the DB), not of "was this new during the scrape."
5. **Observability is a first-class system, three pillars.** Structured logs (correlated),
   metrics, and health — not an afterthought bolted onto each service.
6. **Single source of truth, enforced.** One place for types (`shared/schema.ts`), one for
   env (`shared/config.ts`), one for each domain table. Drift is a CI failure, not a
   convention.
7. **Single-node until proven otherwise.** Correctness assumes one instance per role; that
   assumption is *documented and guarded* (atomic claims), so scaling out is a known, bounded
   change rather than a silent double-send.

---

## 3. The eight systems

```
                         vietmis.vn (source of record)
                               │  scrape
                               ▼
   ┌───────────────────────────────────────────────────────────────────┐
   │ 1. INGESTION (Crawler)   vietmis-http (fetch) → typed records → DB + MinIO │
   └───────────────────────────────────────────────────────────────────┘
                               │ writes patients / prescriptions / files
                               ▼
   ┌───────────────────────────────────────────────────────────────────┐
   │ 2. DATA & CONTRACTS   Postgres (truth) · MinIO (blobs) · Redis      │
   │    (cache) · schema.ts types · branded IDs · outbox · event log     │
   └───────────────────────────────────────────────────────────────────┘
        ▲ read/write            │ new prescription / due reminder
        │                       ▼
   ┌───────────────────────────────────────────────────────────────────┐
   │ 3. WORKFLOW ORCHESTRATION   scheduler (timers) + reconciler +       │
   │    patient state machine → enqueues delivery intents                │
   └───────────────────────────────────────────────────────────────────┘
                               │ outbox_messages rows
                               ▼
   ┌───────────────────────────────────────────────────────────────────┐
   │ 4. DELIVERY (Outbox)   durable worker: claim → send (Zalo) →        │
   │    record → retry/backoff/dead-letter. At-least-once + idempotent    │
   └───────────────────────────────────────────────────────────────────┘
                               │ ZBS / OA send
                               ▼
                        Zalo (patient's phone)

   ┌─────────────────────────┐     ┌─────────────────────────────────────┐
   │ 5. PUBLIC API           │     │ 6. INBOUND WEBHOOK                   │
   │ mini-app: clinic data,  │     │ Zalo OA events + admin commands      │
   │ bookings, profile/auth  │     │ (currently disabled)                 │
   └─────────────────────────┘     └─────────────────────────────────────┘
        both enqueue via outbox (4), read/write via (2)

   ┌───────────────────────────────────────────────────────────────────┐
   │ 7. OBSERVABILITY   structured logs · metrics · health/liveness ·    │
   │    correlation IDs · alerting · dead-man's-switch  (wraps 1–6)      │
   └───────────────────────────────────────────────────────────────────┘
   ┌───────────────────────────────────────────────────────────────────┐
   │ 8. PLATFORM & DEPLOY   Docker Compose · Traefik · Cloudflare Tunnel │
   │    · SOPS secrets · backup→R2 · GitHub-pull deploy                  │
   └───────────────────────────────────────────────────────────────────┘
```

| # | System | Owns (domain) | Reference doc |
|---|---|---|---|
| 1 | **Ingestion (Crawler)** | Scraping vietmis; raw→typed records | [`ingestion-crawler.md`](ingestion-crawler.md) |
| 2 | **Data & Contracts** | Postgres schema, types, branded IDs, outbox, event log, MinIO, Redis | [`data-and-contracts.md`](data-and-contracts.md) |
| 3 | **Workflow Orchestration** | Timers, reconciler, patient state machine | [`workflow-orchestration.md`](workflow-orchestration.md) |
| 4 | **Delivery (Outbox)** | Durable outbound messaging to Zalo | [`delivery-and-outbox.md`](delivery-and-outbox.md) |
| 5 | **Public API** | Mini-app: clinic data, bookings, profile/auth | [`public-api.md`](public-api.md) |
| 6 | **Inbound Webhook** | Zalo OA inbound events + admin commands | [`inbound-webhook.md`](inbound-webhook.md) |
| 7 | **Observability** | Logs, metrics, health, alerting | [`observability.md`](observability.md) |
| 8 | **Platform & Deploy** | Compose, routing, secrets, backup, deploy | [`platform-and-deploy.md`](platform-and-deploy.md) |

**Deployment mapping (unchanged 3 containers + a delivery worker role):**
`backend-scheduler` = Ingestion + Workflow + Delivery worker · `backend-api` = Public API +
Observability cron · `backend-zalo` = Inbound Webhook (gated). All share one codebase, one
Postgres, one Redis, one MinIO.

---

## 4. End-to-end flow (the happy path + where it's made durable)

1. **Ingestion** scrapes vietmis every 5 min, upserts new prescriptions (idempotent).
2. **Workflow reconciler** finds prescriptions with no `prescription_delivery` event and
   creates one — *derived from DB state* (fixes DEL-4), not from scrape-time "new." Bounded
   by the persisted `reconcile_watermark` (initialized to the deploy timestamp) so the first
   pass cannot backfill every historical prescription — see
   [`workflow-orchestration.md`](workflow-orchestration.md).
3. **Workflow** advances the state machine: on due `scheduled_at`, it checks
   `notifications_enabled`, and if on, **enqueues an `outbox_messages` row in the same
   transaction that advances the event** (fixes DEL-1/3/5). If off, it still schedules the
   next stage (fixes DEL-3).
4. **Delivery worker** claims the outbox row atomically, sends via Zalo, and records the
   outcome with the structured error kind; retryable failures back off, permanent ones
   dead-letter and alert (fixes DEL-2).
5. **Observability** threads a `correlationId` from the cron run through workflow → outbox →
   Zalo, emits structured logs + metrics, and the health system alerts on the failure *event*
   (fixes OBS-1/2/6).

The mini-app booking path (System 5) uses the *same* outbox for its confirmation + admin
notify, so a booking's side-effects are durable instead of fire-and-forget (fixes REQ-1).

---

## 5. Canonical shared contracts

**These are binding. Every reference doc must use these exact shapes and names.**

### 5.1 Branded identifiers (System 2)

```ts
// A bare string can't be passed where a PatientCode is expected, and vice-versa.
type Brand<T, B> = T & { readonly __brand: B };
type PatientCode      = Brand<string, "PatientCode">;      // "BN…"
type PrescriptionCode = Brand<string, "PrescriptionCode">; // "DT…"
type ClientId         = Brand<string, "ClientId">;         // UUIDv7
type ZaloUserId       = Brand<string, "ZaloUserId">;
type Phone            = Brand<string, "Phone">;            // normalized "0…"
// Smart constructors validate + brand; they are the ONLY way to mint these.
function toPatientCode(raw: string): PatientCode | null;   // reuse existing regex validators
```

### 5.2 Domain error taxonomy (System 2, used everywhere)

Modeled on the existing exemplar `shared/zalo/errors.ts`.

```ts
type ErrorKind = "crawl" | "parse" | "db" | "delivery" | "auth" | "config" | "unknown";
interface AppError {
  kind: ErrorKind;
  retryable: boolean;        // the ONE bit retry logic reads
  code?: string;             // pg SQLSTATE, Zalo code, etc. — never discarded
  message: string;
  context?: Record<string, unknown>;
  cause?: unknown;
}
// Result type — functions return this OR throw AppError; never return null-as-error.
type Result<T> = { ok: true; value: T } | { ok: false; error: AppError };
```

### 5.3 Event lifecycle (System 3)

```
pending ──claim(atomic CAS)──▶ claimed ──run──┬─▶ done ──▶ (create next stage)
   ▲                                          └─▶ failed ──▶ (recorded; reconciler re-drives)
   │ reaper: claimed older than
   └─ CLAIM_TTL resets to pending             skipped ──▶ (still create next stage)
```
- `patient_workflow_events`: gains **claim fields only** — `claimed_at timestamptz`,
  `claimed_by text` — plus `last_error text`. Claim is `UPDATE…SET status='claimed'…WHERE
  id=$1 AND status='pending' RETURNING *` (atomic; fixes DEL-1/7). A `reaper` job resets
  `claimed` older than `CLAIM_TTL` — the same job also reaps stale outbox claims (§5.4).
- **One retry stack.** Events carry **no** `attempts`, `next_attempt_at`, backoff, or
  dead-letter — all retry machinery lives on `outbox_messages` alone (§5.4). An event
  `failed` is recorded (`last_error`) but non-terminal: the reconciler re-drives it on its
  next pass, so event-level retry is cadence-bound, not backoff-scheduled.
- Per-attempt **send** history lives in the `zalo_messages` audit (every attempt, success or
  fail — fixes DEL-6); there is no separate `event_attempts` table.

### 5.4 Transactional outbox (System 4)

```sql
CREATE TABLE outbox_messages (
  id             uuid PRIMARY KEY,
  dedup_key      text UNIQUE NOT NULL,   -- stable idempotency key (NOT a timestamp)
  aggregate_type text NOT NULL,          -- 'workflow_event' | 'appointment' | 'admin_notify'
  aggregate_id   text NOT NULL,
  channel        text NOT NULL,          -- 'zbs' | 'oa'
  template_id    text,
  payload        jsonb NOT NULL,         -- recipient + params (validated shape)
  status         text NOT NULL,          -- 'pending'|'claimed'|'sent'|'failed'|'dead'
  attempts       int  NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error     jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  sent_at        timestamptz
);
```
- **Producer** (Systems 3/5/6) inserts the row *inside the same transaction* as the state
  change. **Worker** (System 4) claims atomically (`FOR UPDATE SKIP LOCKED`), sends, sets
  `sent`/`failed`, records `last_error` (the `AppError`), backs off retryable, dead-letters
  permanent. `dedup_key` = `${aggregate_type}:${aggregate_id}:${stage}` — stable, so a
  re-send is a no-op at the DB and can be passed to Zalo as its idempotency hint.
- This table is the **only** retry/backoff/dead-letter machinery in the design — event rows
  (§5.3) carry none. The §5.3 reaper also resets outbox rows stuck in `claimed` longer than
  `CLAIM_TTL` back to `pending` with `attempts+1`.

### 5.5 Message envelope (Systems 3/4/5/6 → Zalo)

```ts
interface OutboundMessage {
  recipient: { phone: Phone | null; zaloId: ZaloUserId | null };
  channel: "zbs" | "oa";
  templateId: string;
  params: Record<string, string>;   // pre-validated against the template contract
  dedupKey: string;
}
```

### 5.6 Structured log + correlation (System 7)

```ts
// Every log line is a JSON object. correlationId is generated per cron-run / per HTTP-request
// and threaded through every downstream call.
interface LogEvent {
  ts: string; level: "debug"|"info"|"warn"|"error"; service: string;
  correlationId: string; event: string;         // stable event name, not a prose sentence
  patientCode?: PatientCode; error?: AppError; durationMs?: number;
  [k: string]: unknown;
}
```

### 5.7 Health model (System 7)

- **Liveness** (per container): am I wedged? → 503 → autoheal restart. (Exists.)
- **Readiness** (per container): did I complete a first successful run? (New — fixes CRAWL-4.)
  Internal endpoint for verification scripts + the report — **never** wired to the Docker
  healthcheck/autoheal, which restarts on liveness only.
- **Report** (`/health/report`): every dimension classified `ok|warn|down`; a probe that
  *can't check* is `down`, never a healthy default (fixes OBS-1/2).
- **Alerting**: event-driven on any `down` transition + a daily digest + Healthchecks.io
  dead-man's-switch (exists; extend).

---

## 6. Tech stack (per system)

| System | Language/runtime | Key libs | Storage/infra | External |
|---|---|---|---|---|
| Ingestion | Node/TS (tsx→dist) | native fetch + cheerio (`vietmis-http`); Playwright only for images/medicines/daily sweep | Postgres, MinIO | vietmis.vn |
| Data & Contracts | TS | `pg`, chosen schema lib (zod), ioredis, minio | Postgres, Redis, MinIO | — |
| Workflow | Node/TS | node-cron | Postgres (events, outbox) | — |
| Delivery | Node/TS | (outbox worker) | Postgres (outbox), `zalo_messages` | Zalo OA/ZBS API |
| Public API | Node/TS | express, express-rate-limit | Postgres, Redis | Zalo Graph (soft) |
| Inbound Webhook | Node/TS | express | Postgres | Zalo OA webhook |
| Observability | TS | pino (structured), nodemailer | Postgres SQL views (metrics), R2 log sync, Healthchecks.io | SMTP |
| Platform | — | Docker Compose, Traefik, cloudflared, rclone, SOPS/age | R2 (backup) | Cloudflare, GitHub |

New dependencies this design introduces: **`zod`** (boundary validation) and **`pino`**
(structured logs). Metrics are SQL views over existing tables — no metrics library.
Everything else already present.

---

## 7. Migration stance (how we get there without a rewrite)

The target is reached by the audit's P0→P2 roadmap. Nothing here is big-bang:

- **P0** hardens what exists (process handlers, pg codes, reaper, stop-failing-green). *pg codes and the reaper landed 2026-07-23; process handlers still absent.*
- **P1** introduces the *contracts* (branded IDs, `AppError`, parse-at-boundary, structured
  logs) — additive, one boundary at a time.
- **P2 — the *outbox* (System 4) has landed** (2026-07-23): `outbox_messages` table +
  `setInterval` delivery worker with retry/backoff + dead-letter, plus a reconciler and
  reaper; Systems 3/5 enqueue through it. No broker. Still P2: log shipping + metrics.

Each reference doc ends with a **"Current vs Target"** section mapping today's files to the
target so the change is a diff, not a demolition.

---

## 8. Reference docs

- [`data-and-contracts.md`](data-and-contracts.md) — **read this second**; defines the types everything else uses.
- [`ingestion-crawler.md`](ingestion-crawler.md)
- [`workflow-orchestration.md`](workflow-orchestration.md)
- [`delivery-and-outbox.md`](delivery-and-outbox.md)
- [`public-api.md`](public-api.md)
- [`inbound-webhook.md`](inbound-webhook.md)
- [`observability.md`](observability.md)
- [`platform-and-deploy.md`](platform-and-deploy.md)
