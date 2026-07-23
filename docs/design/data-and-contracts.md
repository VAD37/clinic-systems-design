---
name: design-data-and-contracts
description: System 2 — the data & contracts layer. Postgres schema of record, branded IDs, the domain error taxonomy, the parse-at-every-boundary rule, the event log and transactional outbox tables. The keystone every other system depends on.
---

# System 2 — Data & Contracts

> Status: TARGET-DESIGN (design of record, not current state)

**Read after [`readme.md`](readme.md).** This is the keystone: it owns the types, the
identifiers, the error model, and the storage that Systems 1, 3, 4, 5, 6 all read and write.
If a boundary in another system is fuzzy, the fix lives here.

---

## Role

The single source of truth for **what data is** and **how it moves safely**. It does not run
timers or send messages; it defines the *shapes* and *guarantees* those systems rely on:

- The Postgres schema (the record of truth).
- The TypeScript types that mirror it (`shared/schema.ts`) — including **branded IDs**.
- The **domain error taxonomy** (`AppError`) and the `Result<T>` convention.
- The **parse-at-every-boundary** rule and the `parse*` functions that enforce it.
- The two coordination tables that make the rest reliable: the **event log** (System 3) and
  the **outbox** (System 4).
- Caching (Redis) and blob storage (MinIO) contracts.

## Domain (what it owns)

| Table | Owner writes | Purpose |
|---|---|---|
| `clients` | Ingestion, API | Patient identity + derived `tags` fast-scan cache |
| `vietmis_patients` / `_prescriptions` / `_medicines` / `_files` | Ingestion | Scraped clinical records (idempotent upserts) |
| `patient_workflow_events` | Workflow | Per-patient state machine rows (+ `claimed_at`, `claimed_by`, `last_error` — claim fields only, no retry columns) |
| `outbox_messages` *(shipped 2026-07-23)* | Workflow, API, Webhook (producers) / Delivery (consumer) | Durable outbound intent — and the **only** retry/backoff/dead-letter machinery (fixes DEL-2/5, REQ-1) |
| `workflow_state` *(new)* | Workflow | Key-value singletons — `reconcile_watermark` bounds the reconciler backfill |
| `admin_commands` *(new)* | Webhook (producer) / Scheduler (executor) | Durable admin command queue (sketch in [inbound-webhook.md](inbound-webhook.md)) |
| `health_state` *(new)* | Observability | Persisted per-dimension health state for transition-only alerting |
| `zalo_messages` | Delivery | Send audit — **every attempt**, success or fail (fixes DEL-5) |
| `zalo_contacts` | API, Ingestion | Phone ↔ Zalo UID cache |
| `miniapp_appointments` | API | Mini-app bookings |
| `scheduler_run_log` | Scheduler | Append-only per-run record |
| `settings` / `clinic_config` | NocoDB/operators | Live toggles + public clinic data |

## Contracts it provides (consumed by every other system)

### Branded identifiers — see [`readme.md` §5.1](readme.md#51-branded-identifiers-system-2)
`PatientCode`, `PrescriptionCode`, `ClientId`, `ZaloUserId`, `Phone`. Minted only through
smart constructors that reuse the existing `isValidPatientCode`/`isValidPrescriptionCode`/
`normalizePhone` validators. Fixes **DATA-1**: a `patient_code` can no longer be silently
passed where a `phone` is expected.

### Error taxonomy & `Result<T>` — see [`readme.md` §5.2](readme.md#52-domain-error-taxonomy-system-2-used-everywhere)
`AppError { kind, retryable, code?, message, context?, cause? }`. Every system maps its raw
faults into this:
- Ingestion → `kind:"crawl"|"parse"`, `retryable` from the nature of the nav/DOM failure.
- `db/client.ts` → `kind:"db"`, `code`=pg SQLSTATE (**never discarded** — fixes ERR-3),
  `retryable` true for `40P01`/`57014`, false for `23505`/`23503`.
- `shared/zalo/errors.ts` `ZaloApiError` → mapped to `kind:"delivery"|"auth"`, `code`=Zalo
  code, `retryable`=`isRetryable`. Fixes **ERR-4** (no more flatten-to-`.message`).

`Result<T>` is the return convention for anything that can fail without throwing; it removes
the `null`-means-empty-or-error ambiguity (**ERR-6**).

### The parse-at-every-boundary rule (fixes DATA-2/3/4/5, DATA-9)
The model is the existing `parseEventPayload` (`services/workflows/event-schemas.ts:33`):
take `unknown`, validate shape, handle legacy formats, return `Result<T>` (or null). Adopt
**`zod`** for the schema definitions and derive TS types from them, so the type and the
runtime check can never drift.

| Boundary | Current (defect) | Target `parse*` |
|---|---|---|
| Crawler DOM | `as CrawlerPrescriptionListRow[]` (DATA-2) | `parseCrawlerRows(unknown): Result<Row[]>` in Ingestion |
| Zalo Graph profile | `as ZaloGraphProfile` (DATA-3) | `parseZaloProfile(unknown)` before it becomes `zalo_user_id` |
| Zalo webhook event | field-by-field `as` (DATA-3) | `parseWebhookEvent(unknown)` in Inbound Webhook |
| NocoDB / XHR | `as T` (DATA-4) | `parseNocoResponse<T>(unknown, schema)` |
| DB JSONB read-back | `as VietmisPrescription` etc. | schema-validated read helpers |
| `scheduler_run_log.job_name` | `as JobName` (DATA-5) | membership check against the known set |
| Redis cache blob | `as ClinicPublicData` | validate on read (poison → miss + log) |

### Numeric/date parsing hardening
- `parsePrice` must be **locale-aware** (handle `.`/`,` grouping) with a sanity bound and
  reject-on-fail (fixes **DATA-6** — the `"1.234.567" → 1.234` money bug).
- `parseViDate` must range-validate day *per month* (fixes **DATA-7**).
- Keep the good SQL guards (`COALESCE/NULLIF`, regex-`to_timestamp`), but add an explicit
  "clear" path where blanking a field is legitimate (**DATA-8**).

### DDL this design adds (referenced elsewhere, defined here)

The outbox table is canonical in [`readme.md` §5.4](readme.md#54-transactional-outbox-system-4).
The remaining additions the other docs reference:

```sql
-- patient_workflow_events: claim + failure-record columns (System 3).
-- Deliberately NO attempts / next_attempt_at / backoff columns — the one retry
-- stack lives on outbox_messages (readme §5.3/§5.4). Per-attempt send history
-- is the zalo_messages audit; there is no event_attempts side-table.
ALTER TABLE patient_workflow_events
  ADD COLUMN claimed_at timestamptz,  -- set by the atomic CAS claim; reaper resets stale ones
  ADD COLUMN claimed_by text,         -- claimer identity (container/pid), for reaper + forensics
  ADD COLUMN last_error text;         -- most recent failure, human-readable

-- workflow_state: key-value singletons for System 3.
CREATE TABLE workflow_state (
  key        text PRIMARY KEY,        -- e.g. 'reconcile_watermark'
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- The migration that ships the reconciler seeds reconcile_watermark with the
-- deploy timestamp, so the first pass cannot backfill historical prescriptions
-- (see workflow-orchestration.md).
```

`admin_commands` (System 6 → System 3) is sketched in
[`inbound-webhook.md`](inbound-webhook.md); `health_state` (System 7) is described in
[`observability.md`](observability.md). Both are System 2 tables all the same — every schema
change lands in `db/schema.sql` and applies via `npm run db:init`.

### Retention (append-only ≠ grow-forever)

Pruning policy is deferred to ops, but every append-only table is **bounded by prune, not
unbounded by design** — one line each:

- `outbox_messages` — prune `sent` rows older than ~90 d; `dead` rows kept until manually resolved.
- `patient_workflow_events` — kept (it *is* the patient-communication history); prune only behind an archival dump.
- `zalo_messages` — prune rows older than ~180 d, after the nightly dump has archived them to R2.
- `scheduler_run_log` — prune rows older than ~90 d; health probes only ever read the last 24 h.

## Inputs / Outputs

- **Inbound:** typed records from Ingestion; outbox producers from Workflow/API/Webhook;
  reads from every system.
- **Outbound:** it emits nothing itself — it is the substrate. Its "output" is the guarantee
  that a row, once committed, has a validated shape and a defined lifecycle.

## Storage contracts

- **Postgres** — record of truth. One shared pool per role (`db/client.ts`); errors carry
  SQLSTATE. Schema DDL in `db/schema.sql`, applied via `npm run db:init`.
- **Redis** — cache only, TTL 300 s, **never** authoritative; every read validated, poison
  treated as a miss *and logged* (not the current silent `catch{return null}`).
- **MinIO** — patient file blobs; bucket ensured idempotently on boot.

## Stack

TypeScript (`strict`), `pg`, **`zod`** (new — boundary schemas + derived types), `ioredis`,
`minio`. No ORM. DDL is hand-written SQL (keeps schema legible + reviewable).

## Current vs Target

| Today | Target |
|---|---|
| Bare-string IDs, contract in comments | Branded IDs + smart constructors |
| `as` on external data at 10+ sites | `parse*`/zod at every boundary |
| pg codes discarded (`db/client.ts:47`) | `AppError{kind:"db",code}` |
| `null`/`throw` mixed for failure | `Result<T>` + `AppError` |
| Event status UPDATE-in-place | `+claimed_at/claimed_by/last_error`; per-attempt history in `zalo_messages` |
| `outbox_messages` shipped (2026-07-23) — producers write intent in-txn | `outbox_messages` (§5.4) |
| No validation library | `zod` for external boundaries |

**Cross-refs:** every other design doc points here for its contracts. Defects removed:
DATA-1…10, ERR-3/4/6.
