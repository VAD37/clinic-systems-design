---
name: workflows-service
description: Service contract for the patient workflow runners — the 3-stage message cycle over patient_workflow_events, the notifications_enabled gate, and the real handler semantics.
---

# workflows — Status: CURRENT (verified 2026-07-21)

> Full rewrite from `backend/src/services/workflows/` source (the previous doc body was
> fiction; the interim stub is superseded by this). Template: [_template.md](_template.md).

## PURPOSE

The patient-journey state machine: for each new prescription cycle, send up to three
Zalo messages — prescription notification, return reminder, post-checkup follow-up —
tracked as rows in `patient_workflow_events`. If it dies (or its scheduler triggers
stop), patients silently stop receiving messages while events pile up `pending`.

## MUST / MUST NOT

- **Every send is gated by the single `notifications_enabled` settings row**, read
  per event inside each handler (`shared/db/notifications.ts`). Off ⇒ event marked
  `skipped` (cycle recorded, nothing sent). ⚠ The read **defaults to false on DB
  error** — a Postgres blip looks identical to "operator muted notifications"
  (audit OBS-1; [../operations/runbook.md](../operations/runbook.md)).
- Handlers **never throw** — every outcome is persisted as a status transition.
- Dedup is the DB constraint `UNIQUE (workflow_id, prescription_code, event_type)`
  (`db/schema.sql:239`) + `ON CONFLICT DO NOTHING` — one event per stage per cycle.
- Once an event is `done`, a post-send scheduling failure **must not** flip it back
  (re-driving would duplicate-send) — the scheduling step is isolated outside the send
  try/catch in both chaining handlers.
- MUST NOT import from `services/scheduler/` or `services/zalo/`. Handlers **never send
  inline** — they `enqueueOutbox(...)` to `outbox_messages` in the same DB transaction;
  the delivery worker (`services/delivery/worker.ts`, `cron-outbox-worker`) does the
  actual Zalo send. The old injectable `zaloSend` param is now unused (`_zaloSend`).
- Triggered only by the scheduler (or the manual runner) — no timers of its own.

## LOGIC

State lives in **`patient_workflow_events`** (append-per-stage; status is updated in
place: `pending → running → done | failed | skipped`). `patient_workflows` is just the
one-per-patient parent row; `clients.tags` is at best a derived cache.

**The cycle** (per prescription code):

1. **`prescription_delivery`** — created and fired immediately by the scheduler's
   incremental refresh when a new DT appears
   (`incremental-prescription-refresh.ts:175-210`). Handler
   (`handle-prescription-delivery.ts:50-183`):
   `markEventRunning` (:54) → gate check (:63) → **stale guard**: prescription created
   > 24 h ago ⇒ `skipped` — protects against backlog blasts after downtime (:43,96) →
   enqueue ZBS template `examConfirm` 611469; a null `next_exam_date` substitutes a fake
   +7-day date so the message still goes out, but then **no** downstream events are
   created (:45-48,151-153) → `done`, then schedule `return_reminder` at
   `next_exam_date − 1 day` keeping the prescription's original clock time (:156-174).
2. **`return_reminder`** — drained due-by-now by `cron-reminder-check`
   (`run-workflow.ts:95-119`; also drains legacy `appointment_reminder` rows :99-103).
   Handler (`handle-return-reminder.ts`): re-reads fresh `next_exam_date_at` from the DB
   (the nurse may have edited it) (:52-77); missing exam date ⇒ `failed` (:79-82); enqueues
   template `postCheckup` 611468 (deliberately — 550633 is reserved for mini-app booking
   reminders, :93-94) → `done`, then schedule `post_checkup` at `next_exam_date + 3 days`
   (:125-147).
3. **`post_checkup`** — drained by `cron-post-exam-check` (`run-workflow.ts:121-140`).
   Handler (`handle-post-checkup.ts`): gate → send `postCheckup` → `done`. Final stage;
   creates nothing.

**Cross-cutting:**
- Runners drain up to **1000** events per tick (`run-workflow.ts:39`), each event
  isolated in try/catch; the returned `{processed, failed}` becomes the
  `scheduler_run_log` summary.
- New prescription for the same patient ⇒ `supersedePendingEvents` marks older-cycle
  pending events `skipped` (`shared/db/workflows.ts:97-110`).
- Send-path guard (`zalo-delivery.ts:61-89`): no phone / unregistered template ID /
  any empty template param ⇒ returns null ⇒ handler marks `failed` (empty ZBS DATE
  params would fail -1124 mid-batch otherwise).
- Manual: `runWorkflowForPrescription(code)` fires a whole cycle immediately,
  ignoring schedules (`run-workflow.ts:144-193`).

**Known defect modes (open, by design of this doc to be honest):** `running` orphan on
crash (no reaper — audit DEL-1); `skipped` at stage 1 dead-ends the cycle even if
notifications are re-enabled later (DEL-3). Note `failed` is **no longer terminal** for
the send itself: the enqueued outbox row is retried with backoff by `cron-outbox-worker`
and dead-lettered only after `OUTBOX_MAX_ATTEMPTS`, and `cron-reconciler` re-derives a
`prescription_delivery` event that was dropped between DB write and enqueue (DEL-2 closed).

## DATA IN / OUT

| Boundary | Type | Defined in |
|---|---|---|
| in (drained events) | `WorkflowEventWithPatient` (event + patient join: name, normalized phone, zalo contact) | `shared/db/workflows.ts:17-23` |
| state rows | `PatientWorkflowEvent` / `PatientWorkflowEventInsert`, `WorkflowEventStatus` | `shared/schema.ts:462-476` |
| event payload | per-type parsed by `parseEventPayload` (e.g. `{next_exam_date_iso}`) | `event-schemas.ts` |
| out (enqueue) | `enqueueOutbox(...)` → `OutboxMessageInsert` row in `outbox_messages` (params built by `buildFollowupTemplateParams`); the delivery worker later does the ZBS `sendTemplate` | `outbox_messages` (`shared/schema.ts`), `message-formatters.ts` |
| side effect (at worker send time) | outbound row in `zalo_messages` (written inside `shared/zalo/send.ts`) | `shared/schema.ts:394` |
| reads | `vietmis_prescriptions` (fresh dates/doctor), `settings` (gate) | `db/schema.sql` |

## RUN ALONE

No standalone entrypoint — the runners are library functions. Closest equivalents:

```bash
cd backend && npm run scheduler:once -- --job=reminder-check    # runPendingReturnReminders once
cd backend && npm run scheduler:once -- --job=post-exam-check   # runPendingPostCheckups once
```

(`prescription_delivery` drains inside `--job=incremental-prescription-refresh`, which
needs vietmis + browser env.) In tests, inject `createMockZaloSend` — no real sends.

## HEALTHY RUN LOOKS LIKE

Most 5-min ticks drain nothing: the runner returns `{processed: 0, failed: 0}` with only
the `runService` started/completed pair. A tick that sends, per event ~3 lines:

```
INFO [workflow:run] Processing 1 pending return_reminder event(s)
INFO [workflow:return-reminder] <event-uuid> done — return reminder sent {"msgId":"..."}
INFO [workflow:return-reminder] <event-uuid> post_checkup scheduled {"scheduledAt":"..."}
INFO [cron:reminder-check] completed {"durationMs":1200}
```

Rows: the event flips `pending → done` with `executed_at` set; a follow-up event
appears `pending` with its `scheduled_at`; one `zalo_messages` row `direction='out'`;
one `scheduler_run_log` row with `summary = {"processed":1,"failed":0}`. Duration:
seconds (dominated by the Zalo HTTP call). When the gate is off, the same shape but
`skipped: notifications_enabled is off` lines and **no** `zalo_messages` row.

## VALIDATE

Dev — dedicated vitest projects (DB-backed tests need Postgres + `clinic_test`):

```bash
cd backend && npm run test:workflows          # tests/integration/workflows/ (clinic_test DB)
cd backend && npx vitest run --project=unit tests/unit/workflows/
```

Prod — outcome distribution over the last day
([../operations/runbook.md](../operations/runbook.md) `zalo-delivery` row):

```bash
docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c \
  "SELECT event_type, status, count(*) FROM patient_workflow_events
    WHERE created_at > now() - interval '24 hours' GROUP BY 1,2 ORDER BY 1,2;"
# healthy: mostly done; skipped only if the gate is off; failed should be rare — every
# failed row is a patient who was NOT messaged and will NOT be retried (DEL-2).
```
