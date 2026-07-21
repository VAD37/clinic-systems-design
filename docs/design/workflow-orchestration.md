---
name: design-workflow-orchestration
description: System 3 — cron timers, the reconciler, and the patient state machine that decides which messages are due and enqueues them to the outbox.
---

# System 3 — Workflow Orchestration

> Status: TARGET-DESIGN (design of record, not current state)

**Read after [`readme.md`](readme.md) and [`data-and-contracts.md`](data-and-contracts.md).**

## Role

System 3 is the **decision layer** of patient communication. It answers one question on a
timer — *which message is due, for whom, right now* — and records that decision durably. It
owns no transport: it does **not** talk to Zalo. On a due stage it **enqueues an
`outbox_messages` row and advances the event in the same transaction**; [System 4 —
Delivery](delivery-and-outbox.md) claims that row and sends. This split is the load-bearing
change in the target design — today the handlers send inline (`handle-prescription-delivery.ts:114`),
which is why a send failure and a state-machine failure are the same failure (DEL-2/5).

It is deliberately two collaborating pieces, matching the two current directories:

- **`services/scheduler/`** — timer orchestration only. Registers jobs, holds the crawler
  lock, records run-logs. No business logic. (`scheduler.ts`, `lock.ts`, `liveness.ts`,
  `crawler-guard.ts`, `daily-maintenance.ts`, `incremental-prescription-refresh.ts`, `run-once.ts`.)
- **`services/workflows/`** — the `post_exam` state machine. Per-event runners, payload
  parsing, message formatting. (`run-workflow.ts`, `handle-*.ts`, `event-schemas.ts`,
  `message-formatters.ts`.) Never runs on its own timer — the scheduler drives it.

## Domain (what it owns)

| Thing | Where | Ownership |
|---|---|---|
| Job schedules (code-baked, redeploy to change) | `scheduler.ts:80-85` | Sole owner |
| Crawler exclusivity + per-job locks | `scheduler/lock.ts` | Sole owner (see DEL-7) |
| Per-run audit rows | `scheduler_run_log` | Sole writer |
| The patient state machine | `services/workflows/` | Sole owner |
| `patient_workflow_events` — **the source of truth** | `shared/db/workflows.ts` | Sole writer |
| `clients.tags` — a **derived fast-scan cache**, never authoritative | `shared/db/` | Rebuildable from events |
| The **reconciler** *(new)* — derives missing events from DB state, bounded by the persisted `reconcile_watermark` | *target* | Sole owner |

Schema, branded IDs, the `outbox_messages` DDL, and the event claim columns live in
[System 2](data-and-contracts.md) — System 3 is their producer, not their definer.

## Jobs (schedules baked in `scheduler.ts` — no DB override; redeploy to change)

| Job | Cadence | Purpose |
|---|---|---|
| `cron-incremental-prescription-refresh` | every 5 min | Crawl the prescription list, upsert new DTs, **create `prescription_delivery` events** (target: a reconcile step, not scrape-time novelty — see DEL-4) |
| `cron-reminder-check` | every 5 min | Drain due `return_reminder` events (`runPendingReturnReminders`) |
| `cron-post-exam-check` | every 5 min | Drain due `post_checkup` events (`runPendingPostCheckups`) |
| `cron-daily-maintenance` | daily 02:00 VN | Patient sweep, DB repair, gap detection |
| `cron-medicines-sync` | daily 04:00 VN | Full medicines catalog scrape |
| `cron-zalo-token-refresh` | every 4 h | Proactive Zalo token rotation on the sole refresh writer |
| `reconciler` *(new)* | every 30 min | Derive missing `prescription_delivery` events from DB state, bounded by the `reconcile_watermark` (see below); re-drive `failed` events (closes DEL-4, backstops DEL-2) |
| `reaper` *(new)* | every 1 min | Reset `claimed` rows older than `CLAIM_TTL` back to `pending` — **both** `patient_workflow_events` and `outbox_messages` claims: one job, both tables (closes DEL-1) |

### The reconciler and its watermark

The reconciler is the guarantee behind DEL-4: every prescription eventually gets its
`prescription_delivery` event, derived from persisted DB state, not from scrape-time "new."
It is deliberately **bounded**:

- A persisted **`reconcile_watermark`** (a `workflow_state` key-value row — DDL in
  [System 2](data-and-contracts.md)) is created by the migration that ships the reconciler
  and **initialized to the deploy timestamp**.
- Each pass considers only prescriptions with `exam_date >= reconcile_watermark` and no
  `prescription_delivery` event, creates the missing events, then advances the watermark to
  the pass start time (minus one cadence as a safety lap for in-flight upserts).
- **Why the bound exists:** without it, "prescriptions with no `prescription_delivery`
  event" matches *every historical prescription in the database* on the first deploy — years
  of DTs predating the workflow system — and the reconciler would enqueue a delivery message
  for each of them: a mass mis-notification incident on day one. The watermark makes the
  first pass a no-op for history and an exhaustive guarantee for everything after it.
- The same pass **re-drives `failed` events** (resets them to `pending`); this cadence — not
  a per-row backoff schedule — is the event-level retry (see the lifecycle below).

## The patient state machine

One workflow, **`post_exam`**, with three stages that run strictly in order. Each stage, on
completion, schedules the next; the last completes the cycle.

| Stage (event_type) | Trigger / `scheduled_at` | Message (ZBS template) | Next stage |
|---|---|---|---|
| `prescription_delivery` | new prescription detected → fires on detection | `examConfirm` (563442) | `return_reminder` |
| `return_reminder` | `next_exam_date − 1 day` | reminder | `post_checkup` |
| `post_checkup` | `next_exam_date + 3 days` | follow-up | *(cycle done)* |

Timing config lives in the event `payload` (`next_exam_date_iso`); message *content* is always
fetched fresh at execution time — `parseEventPayload` (`event-schemas.ts:33`) is the model
boundary parser and stays as the shape gate (it already tolerates the legacy `_unix` format).

**Event lifecycle** — the canonical state diagram is [`readme.md` §5.3](readme.md#53-event-lifecycle-system-3). Target shape:

```
pending ──claim (atomic CAS)──▶ claimed ──run──┬─▶ done ─────▶ enqueue outbox + create next stage
   ▲                                            └─▶ failed ───▶ last_error recorded; reconciler re-drives
   │  reaper: claimed older than CLAIM_TTL
   └──────────────────────── resets ───────────┘
                              skipped ─────────▶ still create next stage (notifications off ≠ cycle end)
```

Today the transitions are `pending → running → done|failed|skipped` via unconditional
in-place `UPDATE`s (`workflows.ts:186,193,200,211`), with no `claimed` state and no reaper.
The target adds **claim fields only** — `claimed_at`, `claimed_by` — plus `last_error` on
the row (DDL in System 2). Events carry **no retry machinery**: no `attempts`, no
`next_attempt_at`, no backoff, no event-level dead-letter. There is exactly **one retry
stack** in the design and it lives on `outbox_messages` (System 4). An event `failed` is a
recorded, non-terminal fact: the reconciler resets it to `pending` on its next pass, so
event-level retry is cadence-bound rather than backoff-scheduled. Per-attempt *send*
history lives in the `zalo_messages` audit (System 4) — there is no separate
`event_attempts` table.

## Inputs (what it receives, from whom, contract)

- **From [Ingestion](ingestion-crawler.md):** new/updated `vietmis_prescriptions` rows
  (idempotent upserts). System 3's reconciler reads this table — it does **not** depend on
  the crawler telling it "this was new."
- **From the clock:** `node-cron` / `setInterval` fire the jobs above.
- **From operators (NocoDB):** the single `settings.notifications_enabled` row, read
  **per-event at handler start** via `shared/db/notifications.ts` (a fresh `SELECT` each time,
  never cached). Off → the event is `skipped`.
- **From System 2:** branded IDs (`PatientCode`, `PrescriptionCode`, `ClientId`) and the
  `AppError` taxonomy for classifying failures as retryable or not.

## Outputs (what it emits, to whom, contract)

- **To [System 4 — Delivery](delivery-and-outbox.md):** one `outbox_messages` row per due
  stage with notifications on, inserted **in the same transaction** that flips the event to
  `done`. The envelope is [`readme.md` §5.5](readme.md#55-message-envelope-systems-3456--zalo);
  `dedup_key = workflow_event:{prescriptionCode}:{stage}` — the §5.4 binding format
  `${aggregate_type}:${aggregate_id}:${stage}` — so a re-drive is a DB no-op and a Zalo
  idempotency hint. System 3 never calls Zalo.
- **To System 2:** the next-stage `patient_workflow_events` row. (Per-attempt send history
  is System 4's `zalo_messages` audit — System 3 writes no attempt rows.)
- **To [Observability](observability.md):** structured run-log rows (`scheduler_run_log`),
  liveness signal, and a `correlationId` generated per cron-run and threaded into the outbox
  row so a send can be traced back to the tick that produced it.

## Data contracts & types

- Event lifecycle + the new event columns: [`readme.md` §5.3](readme.md#53-event-lifecycle-system-3).
- Outbox row this system **produces**: [`readme.md` §5.4](readme.md#54-transactional-outbox-system-4).
- Message envelope: [`readme.md` §5.5](readme.md#55-message-envelope-systems-3456--zalo).
- Branded IDs / error taxonomy it consumes: [`readme.md` §5.1](readme.md#51-branded-identifiers-system-2) / [§5.2](readme.md#52-domain-error-taxonomy-system-2-used-everywhere).
- Payload parser to keep: `parseEventPayload` (`services/workflows/event-schemas.ts:33`).

## Failure handling & correctness

System 3 closes these defects from [`../dev/audit.md`](../dev/audit.md):

| ID | Sev | Today | Target mechanism |
|---|---|---|---|
| **DEL-4** | S1 | Incremental treats "code not in `existingCodes`" as new (`incremental-prescription-refresh.ts:136`); a crash between the prescription upsert (`:166`) and `createWorkflowEvent` (`:192`) permanently drops the delivery. | **The reconciler** — derive the missing event from DB state (prescriptions with `exam_date >= reconcile_watermark` and no `prescription_delivery` event), not from scrape-time novelty. *This is the key architectural change*; inline creation becomes an optimization, not the guarantee. The watermark bound (above) is what keeps the first deploy from backfilling history. |
| **DEL-1** | S1 | `markEventRunning` (`workflows.ts:186`) → send → `markEventDone` (`handle-prescription-delivery.ts:133`); the drainer selects only `status='pending'` (`workflows.ts:150`) and nothing resets `running`. A crash mid-handler wedges the row forever; the next stage is never created. | **Atomic claim** (`UPDATE…SET status='claimed'…WHERE id=$1 AND status='pending' RETURNING`) + a **reaper** that resets `claimed` older than `CLAIM_TTL`. |
| **DEL-3** | S1 | Notifications off at `prescription_delivery` skips the event and returns before creating `return_reminder` (`handle-prescription-delivery.ts:63-67` vs `:168`); re-enabling never resurrects it. | **Create the next stage even on `skip`** (or reschedule from source). A mute suppresses a *message*, not the *cycle*. |
| **DEL-2** | S1 | `failed` is terminal — no `attempts`, no `next_attempt_at`, no dead-letter, no alert (`workflows.ts:200`). Any transient blip drops the stage *and every stage after it*. | All retry/backoff/dead-letter lives on the outbox row ([System 4](delivery-and-outbox.md)). The event itself has no retry columns: the **reconciler** re-drives `failed` back to `pending` on its next pass, and an event still failing across passes alerts. |
| **DEL-6** | S3 | Status is `UPDATE`d in place despite the "append-only" schema comment (`workflows.ts:186,193,200,211`); a `running→failed` overwrite loses all but the last error. | Per-attempt delivery history is System 4's `zalo_messages` audit (every attempt, success or fail); the event row keeps only `last_error` and is honestly a *state* row, not the audit. |
| **DEL-7** | S3 | Single-instance is load-bearing: in-memory lock, plain `SELECT` (no `FOR UPDATE SKIP LOCKED`, `workflows.ts:137`), `markEventRunning` is an unconditional UPDATE, not a CAS. A second instance double-sends. | Atomic claim (above) makes the drain safe under concurrency; the single-node assumption is then **documented and guarded**, not merely hoped for. |
| **OBS-1** | S2 | `notifications.ts:25` `catch { return false }` — a DB outage is indistinguishable from an operator mute; every event silently `skipped`, board stays green. | Return `{ value, degraded }`; `degraded` ⇒ health `down` (fail-loud on the record). |
| **ERR-8** | S3 | 9 un-`catch`ed `void insertSchedulerRun` in `scheduler.ts:149-362` — the audit row that liveness/health trust can vanish as an unhandled rejection, so a run that happened looks like it never did. | `.catch(log)` on each; alert on run-log write failure. |

The **skipped-vs-failed** distinction stays a deliberate design choice, but with DEL-3 fixed a
skip no longer amputates the cycle. Retryable/permanent classification is read from the one
`AppError.retryable` bit — the sole input the backoff logic consults.

## Stack

`node-cron` + `setInterval`, TypeScript (`strict`), Postgres. No broker, no queue server — the
"queue" is the `outbox_messages` table drained by a worker (System 4). Schedules stay
code-baked and versioned in the repo; there is no DB override path. Single-node until proven
otherwise, with the concurrency assumption guarded by atomic claims rather than assumed away.

## Current vs Target

| Today | Target |
|---|---|
| Handler sends inline via Zalo (`handle-prescription-delivery.ts:114`) | Handler enqueues an `outbox_messages` row in the advancing txn; System 4 sends |
| Events created from scrape-time "new" (`incremental-…:136`) | **Reconciler** derives missing events from DB state, watermark-bounded (DEL-4) |
| `running` orphan on crash; no reaper (DEL-1) | `claimed` via atomic CAS + reaper on `CLAIM_TTL` |
| `failed` terminal, no retry (DEL-2) | Outbox owns retry/backoff/dead-letter; reconciler re-drives `failed` events |
| `skipped` dead-ends the cycle (DEL-3) | Next stage created even on skip |
| In-place status UPDATEs (DEL-6) | Per-attempt history in `zalo_messages`; event keeps `last_error` only |
| In-memory lock, plain SELECT (DEL-7) | Atomic claim; single-node constraint documented |
| `notifications.ts` fails to `false` silently (OBS-1) | `{ value, degraded }`; degraded ⇒ health `down` |
| 9 fire-and-forget run-log writes (ERR-8) | `.catch(log)` + alert on run-log write failure |

**Cross-refs:** [`readme.md`](readme.md) (spine + §5 contracts) · [`data-and-contracts.md`](data-and-contracts.md) (event/outbox tables, branded IDs, `AppError`) · [`delivery-and-outbox.md`](delivery-and-outbox.md) (the consumer of what this system enqueues) · [`ingestion-crawler.md`](ingestion-crawler.md) (the producer of the prescriptions it reconciles) · [`observability.md`](observability.md) (run-logs, liveness, alerting) · [`../dev/audit.md`](../dev/audit.md) (defects closed: DEL-1/2/3/4/6/7, OBS-1, ERR-8).
