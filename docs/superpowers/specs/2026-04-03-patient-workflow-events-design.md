# Patient Workflow & Event-Driven Reminder System

**Date:** 2026-04-03
**Status:** Approved for implementation

---

## Context

The clinic backend tracks patients from Vietmis (the clinic's EMR system). When a new prescription is detected, the system needs to:
1. Deliver the medicine list to the patient via Zalo
2. Send an appointment reminder before their next exam date
3. Send a post-checkup follow-up after the exam date passes

Previously, `patient_workflows` used multiple rows per patient (one per workflow type/cycle). This design replaces it with **one workflow record per patient** and an **event log table** that tracks all actions across all visit cycles. Events are scheduling records — they do not store message content. All message data is fetched fresh from DB/Vietmis at execution time.

---

## Schema

### `patient_workflows` (rewritten — one row per patient)

| Column | Type | Notes |
|---|---|---|
| `id` | UUID (UUIDv7) | PK |
| `patient_id` | FK → clients (unique) | |
| `patient_code` | FK → vietmis_patients.patient_code (unique) | natural key |
| `created_at` | timestamptz | |
| `updated_at` | timestamptz | |

No stage/status column. All state is derived by querying `patient_workflow_events`. If fast filtering is needed in the future, a tag-refresh pattern (like `clients.tags`) can be added then.

### `patient_workflow_events` (new table)

| Column | Type | Notes |
|---|---|---|
| `id` | UUID (UUIDv7) | PK |
| `workflow_id` | FK → patient_workflows | |
| `prescription_code` | text | groups events by visit cycle; FK to vietmis_prescriptions |
| `event_type` | text | registry key — plain text, not a PG enum |
| `status` | enum | `pending \| running \| done \| failed \| skipped` |
| `scheduled_at` | timestamptz | when this event should fire |
| `executed_at` | timestamptz | nullable — when it actually ran |
| `payload` | jsonb | minimal config only (see Payload Schemas) |
| `created_at` | timestamptz | |

**Unique constraint:** `(workflow_id, prescription_code, event_type)` — one event of each type per prescription cycle. Prevents duplicate sends.

### Event Type Registry (TypeScript / Zod)

`event_type` is a plain text column in Postgres. Type safety lives in TypeScript via a Zod payload registry in `backend/src/services/workflows/event-schemas.ts`:

```typescript
export const workflowEventSchemas = {
  prescription_delivery: z.object({
    next_exam_date_unix: z.number().nullable(), // used to compute reminder scheduled_at
  }),
  appointment_reminder: z.object({
    next_exam_date_unix: z.number().nullable(), // used to compute postcheckup scheduled_at
  }),
  post_checkup: z.object({}),
} satisfies Record<string, z.ZodTypeAny>;

export type WorkflowEventType = keyof typeof workflowEventSchemas;
```

Payloads store **config/timing data only** — never message text, medicine lists, or display content. All display content is fetched fresh at execution time.

To add a new event type: add one entry to the registry object. No DB migration required.

---

## Prescription Cycle & Supersession

Each `prescription_code` represents one examination/visit. The `prescription_code` ties together all events in a cycle:

```
prescription_delivery → appointment_reminder → post_checkup
```

**When a new prescription arrives for a patient who has existing pending events:**
- All `pending` events on the same `workflow_id` with a different (older) `prescription_code` are marked `skipped` immediately (inline, during the same incremental-refresh run)
- The new cycle's events are created fresh

**Safety net (daily maintenance):** the maintenance cron scans for any `pending` events whose `prescription_code` is not the most recent for their patient and marks them `skipped`. Catches edge cases where inline supersession was missed.

---

## Full Event Lifecycle Per Prescription

```
[cron-incremental-prescription-refresh, every 5 min]
  New prescription detected from Vietmis
    → Upsert patient_workflows (create if first visit)
    → Skip if prescription_delivery already exists for this prescription_code (dedup)
    → Mark older pending events on same workflow → skipped (supersession)
    → Insert: prescription_delivery { status=pending, scheduled_at=now+10min }
    → In same run: fire due prescription_delivery events (scheduled_at <= now)
        → Fetch fresh medicine list from DB
        → Send Zalo message (text if zalo_contact_id, template fallback if phone only)
        → prescription_delivery: status=done, executed_at=now
        → If next_exam_date_unix is null: log warning, stop cycle here (no reminder created)
        → Insert: appointment_reminder { status=pending, scheduled_at=next_exam_date - 1 day (midnight VN) }

[cron-reminder-check, daily 6:00 AM VN]
  Query: pending appointment_reminder WHERE scheduled_at::date <= today
    → Fetch fresh patient + prescription from DB
    → Send Zalo appointment reminder
    → appointment_reminder: status=done, executed_at=now
    → Insert: post_checkup { status=pending, scheduled_at=next_exam_date + 3 days }

[cron-post-exam-check, daily 7:00 PM VN]
  Query: pending post_checkup WHERE scheduled_at <= now
    IF workflow_post_exam_enabled = false:
      → post_checkup: status=skipped, executed_at=now
    ELSE:
      → Fetch fresh patient data from DB
      → Send Zalo follow-up message
      → post_checkup: status=done, executed_at=now
      → Cycle complete for this prescription_code (no next event)
```

---

## Cron Job Changes

### Unchanged
| Job | Notes |
|---|---|
| `cron-daily-maintenance` | DB repair + gap detection. New Phase 3 added (orphan supersession). |
| `cron-sync-patients` | Vietmis → clients sync. Untouched. |
| `cron-admin-digest` | Stub. Untouched. |

### Changed
| Job | Old behavior | New behavior |
|---|---|---|
| `cron-incremental-prescription-refresh` | Created `patient_workflows` rows with stage/status | Upserts patient workflow, creates/fires `prescription_delivery` events |
| `cron-reminder-check` | TODO stub | Implemented — fires `appointment_reminder` events daily at 6:00 AM VN |
| `cron-post-exam-check` | Called `runPostExamWorkflows()` against old workflow rows | Queries pending `post_checkup` events, respects enabled/disabled config |

### Config Keys (ClinicConfig additions)

| Key | Type | Default | Notes |
|---|---|---|---|
| `cron_reminder_check` | cron string | `"0 23 * * *"` (UTC = 6AM VN) | Schedule for reminder-check job |
| `cron_post_exam_check` | cron string | `"0 12 * * *"` (UTC = 7PM VN) | Schedule for post-exam-check job |
| `workflow_post_exam_enabled` | `"true" \| "false"` | `"true"` | When false, post_checkup events are skipped instead of sent |

Both cron schedules are already in `ClinicConfig` type (rename/update existing keys). `workflow_post_exam_enabled` is new.

### Admin Manual Trigger

Admin can trigger post-exam-check earlier via Zalo command:
```
/workflow post-exam run
```
Handled in `backend/src/services/zalo/webhook.ts` command dispatch. Respects `workflow_post_exam_enabled` — if disabled, marks events skipped same as the scheduled run.

---

## Zalo Delivery Strategy (unchanged)

1. If patient has `zalo_contact_id` → `sendText()` (direct OA message)
2. Else if patient has phone → `sendTemplate()` (ZBS template fallback)
3. Else → log warning, mark event `skipped`

---

## Files Affected

| File | Change |
|---|---|
| `backend/src/shared/schema.ts` | Rewrite `PatientWorkflow` type; add `PatientWorkflowEvent`, `WorkflowEventType`, `WorkflowEventStatus` |
| `backend/src/shared/config.ts` | Add `workflow_post_exam_enabled` to `ClinicConfigKey` |
| `backend/config/clinic-config.prod.json` | Add/update cron keys + `workflow_post_exam_enabled` |
| `backend/src/services/scheduler/scheduler.ts` | Update `cron-reminder-check` (schedule + handler), update `cron-post-exam-check` (schedule + handler) |
| `backend/src/services/workflows/` | Rewrite: remove old stage machine, add `event-schemas.ts`, `prescription-delivery.ts`, `appointment-reminder.ts`, `post-checkup.ts` |
| `backend/src/services/scheduler/incremental-prescription-refresh.ts` | Replace workflow-row creation with event upsert + supersession logic |
| `backend/src/services/scheduler/daily-maintenance.ts` | Add Phase 3: orphaned event supersession scan |
| `backend/src/services/zalo/webhook.ts` | Add `/workflow post-exam run` admin command |
| `backend/src/services/workflows/run-workflow.ts` | New: `runWorkflowForPrescription(prescriptionCode)` — manually trigger full cycle for a given prescription; used by admin command and unit tests |
| `backend/src/services/workflows/__tests__/workflow-cycle.test.ts` | New: unit test suite (mock DB, mock Zalo, fast-forward clock) |
| DB migration | Drop old `patient_workflows` structure, create new schema + `patient_workflow_events` |

---

## Verification

### Type check & unit tests
1. `cd backend && npx tsc --noEmit`
2. `cd backend && npm test`

### Unit test suite (local "Test" DB, no live Zalo)

Tests run against the local `clinic_test` database using mock patient/prescription data. Zalo send functions are mocked (jest mock or equivalent). Real Zalo delivery tested manually later once a Zalo number is attached.

**Test: full prescription cycle with time fast-forward**
- Insert mock patient + prescription with a known `next_exam_date` (e.g. +7 days from now)
- Run incremental-refresh handler → assert `prescription_delivery` event created (`pending`)
- Fast-forward clock to `scheduled_at` (now + 10 min) → fire pending delivery events
- Assert `prescription_delivery` is `done`, mock Zalo `sendText` was called with correct patient
- Assert `appointment_reminder` event created with `scheduled_at = next_exam_date - 1 day`
- Fast-forward clock to reminder day → run reminder-check handler
- Assert `appointment_reminder` is `done`, mock Zalo called again
- Assert `post_checkup` event created with `scheduled_at = next_exam_date + 3 days`
- Fast-forward to post-checkup day → run post-exam-check handler
- Assert `post_checkup` is `done`, cycle complete

**Test: supersession — new prescription cancels old pending events**
- Insert mock patient with prescription P1 (pending appointment_reminder)
- Insert newer prescription P2 for same patient
- Run incremental-refresh → assert P1's `appointment_reminder` is `skipped`, P2 cycle starts fresh

**Test: disabled post-exam**
- Set `workflow_post_exam_enabled = false`
- Fast-forward to post-checkup day → run handler
- Assert `post_checkup` is `skipped`, no Zalo mock called

**Test: null next_exam_date**
- Insert prescription with no exam date
- Run incremental-refresh → fire delivery
- Assert `prescription_delivery` done, no `appointment_reminder` created, warning logged

**Test: manual trigger for specific prescription**
- Call `runWorkflowForPrescription(prescriptionCode)` directly
- Assert correct events created/fired for that prescription only

All Zalo send functions (`sendText`, `sendTemplate`) are TODO mocks that log the call and return a fake `message_id`. Tests assert these mocks were called with expected arguments.

### Live DB test (deferred)
Run `cron-incremental-prescription-refresh` against production Vietmis data on `clinic_test` DB once a Zalo number is attached. Verify actual message delivery end-to-end.
