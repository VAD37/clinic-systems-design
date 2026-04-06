# Patient Workflow Events Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the old per-prescription `patient_workflows` state machine with a patient-centric model (one workflow row per patient) and an append-only `patient_workflow_events` log that drives prescription delivery, appointment reminders, and post-checkup messages via Zalo.

**Architecture:** One `patient_workflows` row per patient (keyed by `patient_code`). A separate `patient_workflow_events` table holds scheduling records for each action in a prescription cycle (`prescription_delivery → appointment_reminder → post_checkup`). Events carry only minimal timing config; all message content is fetched fresh from DB at execution time. Zalo delivery is injectable for testing.

**Tech Stack:** TypeScript (strict), PostgreSQL, `tsx`, `uuid` (UUIDv7), `zod`, `node-cron`. No Jest — custom assert-based test runner against `clinic_test` DB.

**Spec:** `docs/superpowers/specs/2026-04-03-patient-workflow-events-design.md`

---

## File Map

| File | Action | Purpose |
|---|---|---|
| `backend/src/db/schema.sql` | Modify | New patient_workflows + new patient_workflow_events tables |
| `backend/src/db/migrate-workflow-rewrite.ts` | Create | One-time drop+recreate migration for existing DBs |
| `backend/src/shared/schema.ts` | Modify | Rewrite PatientWorkflow types, add event types, add config key |
| `backend/config/clinic-config.prod.json` | Modify | 6AM/7PM VN cron times, add workflow_post_exam_enabled |
| `backend/src/shared/db/workflows.ts` | Replace | New event-based DB helpers (upsert, create event, query, transitions) |
| `backend/src/services/workflows/event-schemas.ts` | Create | Zod payload registry for event types |
| `backend/src/services/workflows/message-formatters.ts` | Create | Zalo message text formatters (moved from post-exam.ts) |
| `backend/src/services/workflows/zalo-delivery.ts` | Create | Injectable Zalo send helper |
| `backend/src/services/workflows/handle-prescription-delivery.ts` | Create | Fires prescription_delivery events |
| `backend/src/services/workflows/handle-appointment-reminder.ts` | Create | Fires appointment_reminder events |
| `backend/src/services/workflows/handle-post-checkup.ts` | Create | Fires post_checkup events (respects enabled flag) |
| `backend/src/services/workflows/run-workflow.ts` | Create | `runWorkflowForPrescription()` + per-type pending runners |
| `backend/src/services/workflows/post-exam.ts` | Delete | Replaced by the four files above |
| `backend/src/services/scheduler/incremental-prescription-refresh.ts` | Modify | Replace `ensurePostExamWorkflow` with event upsert + supersession |
| `backend/src/services/scheduler/scheduler.ts` | Modify | Implement reminder-check and post-exam-check stubs |
| `backend/src/services/scheduler/daily-maintenance.ts` | Modify | Add Phase 3: orphan event supersession scan |
| `backend/src/services/zalo/webhook.ts` | Modify | Add `/workflow post-exam run` admin command |
| `backend/src/services/workflows/__tests__/run-workflow-cycle-test.ts` | Create | Full cycle integration tests against clinic_test DB |
| `backend/package.json` | Modify | Add `test:workflow:cycle` script |

---

## Task 1: Update DB Schema

**Files:**
- Modify: `backend/src/db/schema.sql`

- [ ] **Step 1: Replace the patient_workflows table definition in schema.sql**

Find the block starting at `-- ── 8. Patient Workflows` and replace it entirely:

```sql
-- ── 8. Patient Workflows ───────────────────────────────────────────────────────
-- One row per patient. Source of truth for workflow identity.
-- State is derived by querying patient_workflow_events.

CREATE TABLE IF NOT EXISTS patient_workflows (
  id           UUID         PRIMARY KEY,           -- UUIDv7, generated in app code
  patient_id   UUID         NOT NULL UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
  patient_code TEXT         NOT NULL UNIQUE,       -- FK-equivalent to vietmis_patients.patient_code
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS pw_patient_code_idx ON patient_workflows (patient_code);

-- ── 8b. Patient Workflow Events ────────────────────────────────────────────────
-- Append-only event log. One event per action per prescription cycle.
-- event_type is plain TEXT (not PG enum) — add new types without migration.
-- Unique constraint prevents duplicate events per cycle.

CREATE TABLE IF NOT EXISTS patient_workflow_events (
  id               UUID         PRIMARY KEY,           -- UUIDv7
  workflow_id      UUID         NOT NULL REFERENCES patient_workflows(id) ON DELETE CASCADE,
  prescription_code TEXT        NOT NULL,              -- groups events by visit cycle
  event_type       TEXT         NOT NULL,              -- 'prescription_delivery' | 'appointment_reminder' | 'post_checkup'
  status           TEXT         NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped')),
  scheduled_at     TIMESTAMPTZ,                        -- when to fire (NULL = immediately)
  executed_at      TIMESTAMPTZ,                        -- when it actually ran
  payload          JSONB        NOT NULL DEFAULT '{}', -- minimal timing config only
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (workflow_id, prescription_code, event_type)  -- one per type per cycle
);

CREATE INDEX IF NOT EXISTS pwe_workflow_id_idx    ON patient_workflow_events (workflow_id);
CREATE INDEX IF NOT EXISTS pwe_status_sched_idx   ON patient_workflow_events (status, scheduled_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS pwe_type_status_idx    ON patient_workflow_events (event_type, status);
```

- [ ] **Step 2: Remove the old indexes that reference the deleted columns**

Delete these four lines from schema.sql (they reference the old table structure):
```sql
CREATE INDEX IF NOT EXISTS pw_patient_id_idx     ON patient_workflows (patient_id);
CREATE INDEX IF NOT EXISTS pw_status_sched_idx   ON patient_workflows (scheduled_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS pw_workflow_stage_idx ON patient_workflows (workflow, stage);
CREATE INDEX IF NOT EXISTS pw_status_active_idx  ON patient_workflows (status)
  WHERE status IN ('pending', 'running');
```

---

## Task 2: Create Migration Script

**Files:**
- Create: `backend/src/db/migrate-workflow-rewrite.ts`

This script drops the old tables and re-creates them. Run once on any existing DB before using the new code. Safe only on `clinic_test`.

- [ ] **Step 1: Create the migration script**

```typescript
/**
 * migrate-workflow-rewrite.ts — One-time migration: drop old patient_workflows,
 * create new patient_workflows + patient_workflow_events.
 *
 * Safety guard: only runs against clinic_test DB.
 * Run: cross-env DB_NAME=clinic_test tsx --env-file=../.env src/db/migrate-workflow-rewrite.ts
 */

import { query, closePool } from "./client";

const dbName = process.env["DB_NAME"] ?? "clinic";
if (dbName !== "clinic_test") {
  console.error(`ABORT: DB_NAME=${dbName}. This migration only runs against clinic_test.`);
  process.exit(1);
}

async function migrate(): Promise<void> {
  console.log("=== Workflow schema rewrite migration ===");

  console.log("Dropping old tables (CASCADE)...");
  await query("DROP TABLE IF EXISTS patient_workflow_events CASCADE");
  await query("DROP TABLE IF EXISTS patient_workflows CASCADE");
  console.log("  Dropped.");

  console.log("Creating patient_workflows (one row per patient)...");
  await query(`
    CREATE TABLE patient_workflows (
      id           UUID         PRIMARY KEY,
      patient_id   UUID         NOT NULL UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
      patient_code TEXT         NOT NULL UNIQUE,
      created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    )
  `);
  await query("CREATE INDEX pw_patient_code_idx ON patient_workflows (patient_code)");
  console.log("  Created patient_workflows.");

  console.log("Creating patient_workflow_events...");
  await query(`
    CREATE TABLE patient_workflow_events (
      id                UUID         PRIMARY KEY,
      workflow_id       UUID         NOT NULL REFERENCES patient_workflows(id) ON DELETE CASCADE,
      prescription_code TEXT         NOT NULL,
      event_type        TEXT         NOT NULL,
      status            TEXT         NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped')),
      scheduled_at      TIMESTAMPTZ,
      executed_at       TIMESTAMPTZ,
      payload           JSONB        NOT NULL DEFAULT '{}',
      created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
      UNIQUE (workflow_id, prescription_code, event_type)
    )
  `);
  await query(`
    CREATE INDEX pwe_workflow_id_idx  ON patient_workflow_events (workflow_id)
  `);
  await query(`
    CREATE INDEX pwe_status_sched_idx ON patient_workflow_events (status, scheduled_at)
    WHERE status = 'pending'
  `);
  await query(`
    CREATE INDEX pwe_type_status_idx  ON patient_workflow_events (event_type, status)
  `);
  console.log("  Created patient_workflow_events.");

  console.log("Migration complete.");
  await closePool();
}

migrate().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
```

- [ ] **Step 2: Run migration against clinic_test**

```bash
cd backend && cross-env DB_NAME=clinic_test tsx --env-file=../.env src/db/migrate-workflow-rewrite.ts
```

Expected output:
```
=== Workflow schema rewrite migration ===
Dropping old tables (CASCADE)...
  Dropped.
Creating patient_workflows (one row per patient)...
  Created patient_workflows.
Creating patient_workflow_events...
  Created patient_workflow_events.
Migration complete.
```

---

## Task 3: Update TypeScript Types

**Files:**
- Modify: `backend/src/shared/schema.ts`

- [ ] **Step 1: Replace the PatientWorkflow section**

Find the block starting at `// ── Patient Workflows` (around line 366) and replace through `PatientWorkflowInsert`:

```typescript
// ── Patient Workflows — one row per patient ───────────────────────────────────
// State is derived from patient_workflow_events. No stage/status here.

export type PatientWorkflow = {
  id:           string;   // UUIDv7
  patient_id:   string;   // FK → clients.id (unique)
  patient_code: string;   // FK-equivalent to vietmis_patients.patient_code (unique)
  created_at:   Date;
  updated_at:   Date;
};

export type PatientWorkflowInsert = Omit<PatientWorkflow, "created_at" | "updated_at">;

// ── Patient Workflow Events — append-only event log ───────────────────────────
// One event per action per prescription cycle.
// event_type is a plain string — add new types in event-schemas.ts without DB migration.

export type WorkflowEventStatus = "pending" | "running" | "done" | "failed" | "skipped";

export type PatientWorkflowEvent = {
  id:                string;              // UUIDv7
  workflow_id:       string;              // FK → patient_workflows.id
  prescription_code: string;              // groups events by visit cycle
  event_type:        string;              // 'prescription_delivery' | 'appointment_reminder' | 'post_checkup'
  status:            WorkflowEventStatus;
  scheduled_at:      Date | null;         // when to fire
  executed_at:       Date | null;         // when it actually ran
  payload:           Record<string, unknown>; // minimal timing config — see event-schemas.ts
  created_at:        Date;
};

export type PatientWorkflowEventInsert = Omit<PatientWorkflowEvent, "created_at">;
```

- [ ] **Step 2: Add `workflow_post_exam_enabled` to ClinicConfigKey**

Find the `ClinicConfigKey` type and add one entry after `cron_post_exam_check`:

```typescript
  | "cron_post_exam_check"                  // { enabled, cron, note }
  | "workflow_post_exam_enabled"            // "true" | "false" — skip post_checkup sends when false
```

- [ ] **Step 3: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: 0 errors (the old `WorkflowStatus` type and `PatientWorkflowInsert` with the old shape are gone — any files still importing them will show errors here, which we fix in later tasks).

---

## Task 4: Update Config

**Files:**
- Modify: `backend/config/clinic-config.prod.json`

- [ ] **Step 1: Update cron times and add the new config key**

Replace the three lines for `cron_reminder_check`, `cron_post_exam_check`, and add `workflow_post_exam_enabled`:

```json
"cron_reminder_check":   { "enabled": false, "cron": "0 23 * * *", "note": "06:00 VN (UTC+7) — appointment reminders, disabled until Zalo integration complete" },
"cron_post_exam_check":  { "enabled": false, "cron": "0 12 * * *", "note": "19:00 VN (UTC+7) — post-checkup messages, disabled until Zalo integration complete" },
"workflow_post_exam_enabled": "true",
```

---

## Task 5: Replace DB Helpers

**Files:**
- Replace all content: `backend/src/shared/db/workflows.ts`

- [ ] **Step 1: Write the new helpers**

```typescript
/**
 * shared/db/workflows.ts — Type-safe helpers for patient_workflows + patient_workflow_events.
 *
 * Called by:
 *   services/workflows/   (create events, query pending, mark transitions)
 *   services/scheduler/   (upsert workflow when new prescription detected)
 *
 * Never import from services/ — this is a shared library.
 */

import { query } from "../../db/client";
import { v7 as uuidv7 } from "uuid";
import type { PatientWorkflow, PatientWorkflowEvent, WorkflowEventStatus } from "../schema";

// ── Join result used by event handlers ───────────────────────────────────────

export type WorkflowEventWithPatient = PatientWorkflowEvent & {
  patient_id:              string;        // from patient_workflows
  patient_code:            string;        // from patient_workflows
  client_full_name:        string | null; // from clients
  client_phone_normalized: string | null; // from clients
  client_zalo_contact_id:  string | null; // from clients
};

// ── Upsert patient workflow (one per patient) ────────────────────────────────

export async function upsertPatientWorkflow(opts: {
  patientId:   string;
  patientCode: string;
}): Promise<string> {
  const id = uuidv7();
  await query(
    `INSERT INTO patient_workflows (id, patient_id, patient_code)
     VALUES ($1, $2, $3)
     ON CONFLICT (patient_id) DO UPDATE SET updated_at = NOW()
     RETURNING id`,
    [id, opts.patientId, opts.patientCode],
  );
  // Re-fetch in case the ON CONFLICT path returned the existing id
  const res = await query<{ id: string }>(
    "SELECT id FROM patient_workflows WHERE patient_id = $1",
    [opts.patientId],
  );
  return res.rows[0]!.id;
}

export async function getWorkflowByPatientCode(
  patientCode: string,
): Promise<PatientWorkflow | null> {
  const res = await query<PatientWorkflow>(
    "SELECT * FROM patient_workflows WHERE patient_code = $1",
    [patientCode],
  );
  return res.rows[0] ?? null;
}

// ── Events ───────────────────────────────────────────────────────────────────

export async function createWorkflowEvent(opts: {
  workflowId:       string;
  prescriptionCode: string;
  eventType:        string;
  payload:          Record<string, unknown>;
  scheduledAt?:     Date | null;
}): Promise<string> {
  const id = uuidv7();
  await query(
    `INSERT INTO patient_workflow_events
       (id, workflow_id, prescription_code, event_type, payload, scheduled_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (workflow_id, prescription_code, event_type) DO NOTHING`,
    [id, opts.workflowId, opts.prescriptionCode, opts.eventType,
     JSON.stringify(opts.payload), opts.scheduledAt ?? null],
  );
  // Return existing id if conflict
  const res = await query<{ id: string }>(
    `SELECT id FROM patient_workflow_events
      WHERE workflow_id = $1 AND prescription_code = $2 AND event_type = $3`,
    [opts.workflowId, opts.prescriptionCode, opts.eventType],
  );
  return res.rows[0]!.id;
}

export async function hasWorkflowEvent(
  workflowId:       string,
  prescriptionCode: string,
  eventType:        string,
): Promise<boolean> {
  const res = await query<{ exists: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM patient_workflow_events
        WHERE workflow_id = $1 AND prescription_code = $2 AND event_type = $3
     ) AS exists`,
    [workflowId, prescriptionCode, eventType],
  );
  return res.rows[0]?.exists ?? false;
}

/** Mark all pending events for this workflow that belong to older prescription codes as skipped. */
export async function supersedePendingEvents(
  workflowId:              string,
  currentPrescriptionCode: string,
): Promise<number> {
  const res = await query<{ count: string }>(
    `UPDATE patient_workflow_events
        SET status = 'skipped'
      WHERE workflow_id        = $1
        AND prescription_code != $2
        AND status            = 'pending'
     RETURNING id`,
    [workflowId, currentPrescriptionCode],
  );
  return res.rowCount ?? 0;
}

/** Query pending events of a given type, optionally filtered to those due by a date. */
export async function getPendingEvents(
  eventType:  string,
  opts: { byDate?: Date; ignoreSchedule?: boolean; limit?: number } = {},
): Promise<WorkflowEventWithPatient[]> {
  const dateClause = opts.ignoreSchedule
    ? ""
    : "AND (pwe.scheduled_at IS NULL OR pwe.scheduled_at::date <= $2::date)";
  const params: unknown[] = [eventType];
  if (!opts.ignoreSchedule) params.push(opts.byDate ?? new Date());

  const res = await query<WorkflowEventWithPatient>(
    `SELECT
       pwe.*,
       pw.patient_id,
       pw.patient_code,
       c.full_name          AS client_full_name,
       c.phone_normalized   AS client_phone_normalized,
       c.zalo_contact_id    AS client_zalo_contact_id
     FROM patient_workflow_events pwe
     JOIN patient_workflows pw ON pw.id = pwe.workflow_id
     JOIN clients c ON c.id = pw.patient_id
     WHERE pwe.event_type = $1
       AND pwe.status     = 'pending'
       ${dateClause}
     ORDER BY pwe.scheduled_at ASC NULLS FIRST
     LIMIT ${opts.limit ?? 100}`,
    params,
  );
  return res.rows;
}

// ── Event status transitions ─────────────────────────────────────────────────

export async function markEventRunning(eventId: string): Promise<void> {
  await query(
    "UPDATE patient_workflow_events SET status = 'running' WHERE id = $1",
    [eventId],
  );
}

export async function markEventDone(eventId: string): Promise<void> {
  await query(
    "UPDATE patient_workflow_events SET status = 'done', executed_at = NOW() WHERE id = $1",
    [eventId],
  );
}

export async function markEventFailed(eventId: string, error: string): Promise<void> {
  await query(
    `UPDATE patient_workflow_events
        SET status  = 'failed',
            payload = jsonb_set(COALESCE(payload, '{}'), '{error}', to_jsonb($2::text)),
            executed_at = NOW()
      WHERE id = $1`,
    [eventId, error],
  );
}

export async function markEventSkipped(eventId: string): Promise<void> {
  await query(
    "UPDATE patient_workflow_events SET status = 'skipped', executed_at = NOW() WHERE id = $1",
    [eventId],
  );
}

/** Phase 3 orphan scan: skip any pending events whose prescription_code is not the newest for their patient. */
export async function skipOrphanedPendingEvents(): Promise<number> {
  const res = await query(
    `UPDATE patient_workflow_events pwe
        SET status = 'skipped'
       FROM patient_workflows pw
      WHERE pwe.workflow_id  = pw.id
        AND pwe.status       = 'pending'
        AND pwe.prescription_code != (
          SELECT vp.prescription_code
            FROM vietmis_prescriptions vp
           WHERE vp.patient_code = pw.patient_code
           ORDER BY vp.created_at_unix DESC NULLS LAST, vp.id DESC
           LIMIT 1
        )`,
  );
  return res.rowCount ?? 0;
}
```

---

## Task 6: Create Event Schemas (Zod Registry)

**Files:**
- Create: `backend/src/services/workflows/event-schemas.ts`

Note: the project does not currently use Zod. Since `strict: true` is enforced, use a lightweight manual approach matching existing patterns (no external dependency to add).

- [ ] **Step 1: Create the schema file**

```typescript
/**
 * event-schemas.ts — Payload schemas for patient_workflow_events.
 *
 * event_type is stored as plain TEXT in Postgres — add new types here without DB migration.
 * Payloads contain ONLY timing config. Message content is always fetched fresh at execution time.
 */

export type PrescriptionDeliveryPayload = {
  next_exam_date_unix: number | null; // used to compute appointment_reminder scheduled_at
};

export type AppointmentReminderPayload = {
  next_exam_date_unix: number | null; // used to compute post_checkup scheduled_at
};

export type PostCheckupPayload = Record<string, never>; // no config needed

export type WorkflowEventPayloadMap = {
  prescription_delivery:  PrescriptionDeliveryPayload;
  appointment_reminder:   AppointmentReminderPayload;
  post_checkup:           PostCheckupPayload;
};

export type WorkflowEventType = keyof WorkflowEventPayloadMap;

export const WORKFLOW_EVENT_TYPES: readonly WorkflowEventType[] = [
  "prescription_delivery",
  "appointment_reminder",
  "post_checkup",
] as const;

/** Parse and validate a raw payload JSON from DB for a given event type. Throws on invalid shape. */
export function parseEventPayload<T extends WorkflowEventType>(
  eventType: T,
  raw: unknown,
): WorkflowEventPayloadMap[T] {
  if (raw === null || typeof raw !== "object") {
    throw new Error(`Invalid payload for ${eventType}: expected object, got ${typeof raw}`);
  }

  if (eventType === "prescription_delivery") {
    const p = raw as Record<string, unknown>;
    const nextExam = p["next_exam_date_unix"];
    if (nextExam !== null && nextExam !== undefined && typeof nextExam !== "number") {
      throw new Error(`prescription_delivery payload: next_exam_date_unix must be number or null`);
    }
    return { next_exam_date_unix: (nextExam as number | null) ?? null } as WorkflowEventPayloadMap[T];
  }

  if (eventType === "appointment_reminder") {
    const p = raw as Record<string, unknown>;
    const nextExam = p["next_exam_date_unix"];
    if (nextExam !== null && nextExam !== undefined && typeof nextExam !== "number") {
      throw new Error(`appointment_reminder payload: next_exam_date_unix must be number or null`);
    }
    return { next_exam_date_unix: (nextExam as number | null) ?? null } as WorkflowEventPayloadMap[T];
  }

  if (eventType === "post_checkup") {
    return {} as WorkflowEventPayloadMap[T];
  }

  throw new Error(`Unknown event type: ${eventType as string}`);
}
```

---

## Task 7: Create Message Formatters

**Files:**
- Create: `backend/src/services/workflows/message-formatters.ts`

These are extracted verbatim from `post-exam.ts`. Do not change the message content.

- [ ] **Step 1: Create the formatters file**

```typescript
/**
 * message-formatters.ts — Zalo message text formatters for patient workflow events.
 * Content is in Vietnamese. Do not alter wording without clinical approval.
 */

export interface MedicineRow {
  name:     string;
  quantity: number | null;
  unit:     string | null;
  usage:    string | null;
}

export function formatMedicineList(
  clientName:   string | null,
  prescCode:    string,
  nextExamUnix: number | null,
  medicines:    MedicineRow[],
): string {
  const name  = clientName ?? "bạn";
  const lines: string[] = [
    `Xin chào ${name}!`,
    `Đây là danh sách thuốc theo đơn ${prescCode}:`,
    "",
  ];

  for (const m of medicines) {
    const qty  = m.quantity != null ? `${m.quantity} ${m.unit ?? ""}`.trim() : "";
    const desc = [qty, m.usage].filter(Boolean).join(" — ");
    lines.push(`• ${m.name}${desc ? ": " + desc : ""}`);
  }

  if (nextExamUnix) {
    const d  = new Date(nextExamUnix * 1000);
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const yy = d.getFullYear();
    lines.push("", `Ngày tái khám: ${dd}/${mm}/${yy}`);
  }

  lines.push("", "Phòng khám Cơ Xương Khớp — 0968945045");
  return lines.join("\n");
}

export function formatAppointmentReminder(
  clientName:   string | null,
  nextExamUnix: number,
): string {
  const name = clientName ?? "bạn";
  const d    = new Date(nextExamUnix * 1000);
  const dd   = String(d.getDate()).padStart(2, "0");
  const mm   = String(d.getMonth() + 1).padStart(2, "0");
  const yy   = d.getFullYear();
  return [
    `Xin chào ${name}!`,
    `Nhắc nhở: ngày mai (${dd}/${mm}/${yy}) là ngày tái khám của bạn.`,
    "Phòng khám mở cửa từ 7:30 – 11:30 và 13:30 – 17:30.",
    "Phòng khám Cơ Xương Khớp — 0968945045",
  ].join("\n");
}

export function formatPostCheckup(clientName: string | null): string {
  const name = clientName ?? "bạn";
  return [
    `Xin chào ${name}!`,
    "Sau lần tái khám vừa rồi, bạn có cảm thấy khỏe hơn không?",
    "Vui lòng cho chúng tôi biết tình trạng sức khỏe của bạn.",
    "Phòng khám Cơ Xương Khớp — 0968945045",
  ].join("\n");
}
```

---

## Task 8: Create Zalo Delivery Helper

**Files:**
- Create: `backend/src/services/workflows/zalo-delivery.ts`

- [ ] **Step 1: Create the injectable delivery helper**

```typescript
/**
 * zalo-delivery.ts — Injectable Zalo send helper for workflow event handlers.
 *
 * In production: use defaultZaloSend (real Zalo API).
 * In tests:      inject mockZaloSend to avoid real API calls.
 *
 * TODO: replace with actual Zalo integration once OA number is confirmed.
 */

import { sendText, sendTemplate } from "../../shared/zalo/send";
import { config }                 from "../../shared/config";
import { logger }                 from "../../shared/logger";

export type ZaloSendFn = (
  zaloContactId:   string | null,
  phoneNormalized: string | null,
  text:            string,
) => Promise<string | null>;

/**
 * Default production sender.
 * 1. Direct OA text if patient has a linked zalo_contact_id.
 * 2. ZBS template fallback if phone only.
 * 3. Returns null if no contact info — caller logs warning and marks event skipped.
 */
export const defaultZaloSend: ZaloSendFn = async (zaloContactId, phone, text) => {
  if (zaloContactId) {
    return sendText(zaloContactId, text);
  }
  if (phone) {
    // TODO: confirm ZBS template ID supports a free-form "message" param
    return sendTemplate(phone, config.zalo.zbsTemplateId(), { message: text });
  }
  return null;
};

/**
 * Mock sender for unit tests. Logs the call and returns a deterministic fake message_id.
 * Tracks all sent messages in the provided array.
 */
export function createMockZaloSend(
  sent: Array<{ to: string | null; text: string }>,
): ZaloSendFn {
  return async (zaloContactId, phone, text) => {
    const to = zaloContactId ?? phone;
    sent.push({ to, text });
    logger.info("mock-zalo", `[MOCK] would send to ${to ?? "NO_CONTACT"}: ${text.slice(0, 60)}...`);
    return `mock-msg-${Date.now()}`;
  };
}
```

---

## Task 9: Create Prescription Delivery Handler

**Files:**
- Create: `backend/src/services/workflows/handle-prescription-delivery.ts`

- [ ] **Step 1: Write the handler**

```typescript
/**
 * handle-prescription-delivery.ts — Fires a prescription_delivery event.
 *
 * Fetches medicines fresh from DB, sends the list via Zalo,
 * then creates the appointment_reminder event for next_exam_date - 1 day.
 * If next_exam_date is null, logs a warning and ends the cycle here.
 */

import { query }                 from "../../db/client";
import { logger }                from "../../shared/logger";
import {
  markEventRunning,
  markEventDone,
  markEventFailed,
  createWorkflowEvent,
}                                from "../../shared/db/workflows";
import type { WorkflowEventWithPatient } from "../../shared/db/workflows";
import { parseEventPayload }     from "./event-schemas";
import { formatMedicineList, type MedicineRow } from "./message-formatters";
import { defaultZaloSend, type ZaloSendFn } from "./zalo-delivery";

const SVC = "workflow:prescription-delivery";

export async function handlePrescriptionDelivery(
  event:    WorkflowEventWithPatient,
  zaloSend: ZaloSendFn = defaultZaloSend,
): Promise<void> {
  await markEventRunning(event.id);

  try {
    const payload = parseEventPayload("prescription_delivery", event.payload);

    // Fetch medicines fresh from DB
    const medsRes = await query<MedicineRow>(
      `SELECT name, quantity, unit, usage
         FROM vietmis_prescription_medicines
        WHERE prescription_code = $1
        ORDER BY sort_order`,
      [event.prescription_code],
    );

    const text = formatMedicineList(
      event.client_full_name,
      event.prescription_code,
      payload.next_exam_date_unix,
      medsRes.rows,
    );

    const msgId = await zaloSend(
      event.client_zalo_contact_id,
      event.client_phone_normalized,
      text,
    );

    if (msgId === null) {
      logger.warn(SVC, `${event.id} skipped: no contact info for patient_id=${event.patient_id}`);
      await markEventFailed(event.id, "no zalo contact or phone");
      return;
    }

    await markEventDone(event.id);
    logger.info(SVC, `${event.id} done — medicine list sent`, { msgId });

    // Schedule appointment_reminder
    if (!payload.next_exam_date_unix) {
      logger.warn(SVC, `${event.id} no next_exam_date — appointment_reminder not created`);
      return;
    }

    const reminderDate = new Date((payload.next_exam_date_unix - 86400) * 1000); // -1 day
    // Midnight VN (UTC+7): subtract the sub-day portion so it fires at start of that day
    reminderDate.setUTCHours(0, 0, 0, 0);

    await createWorkflowEvent({
      workflowId:       event.workflow_id,
      prescriptionCode: event.prescription_code,
      eventType:        "appointment_reminder",
      payload:          { next_exam_date_unix: payload.next_exam_date_unix },
      scheduledAt:      reminderDate,
    });

    logger.info(SVC, `${event.id} appointment_reminder scheduled`, {
      scheduledAt: reminderDate.toISOString(),
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await markEventFailed(event.id, error);
    logger.error(SVC, `${event.id} failed: ${error}`);
  }
}
```

---

## Task 10: Create Appointment Reminder Handler

**Files:**
- Create: `backend/src/services/workflows/handle-appointment-reminder.ts`

- [ ] **Step 1: Write the handler**

```typescript
/**
 * handle-appointment-reminder.ts — Fires an appointment_reminder event.
 *
 * Fetches latest prescription data from DB, sends the reminder via Zalo,
 * then creates the post_checkup event for next_exam_date + 3 days.
 */

import { query }                  from "../../db/client";
import { logger }                 from "../../shared/logger";
import {
  markEventRunning,
  markEventDone,
  markEventFailed,
  createWorkflowEvent,
}                                 from "../../shared/db/workflows";
import type { WorkflowEventWithPatient } from "../../shared/db/workflows";
import { parseEventPayload }      from "./event-schemas";
import { formatAppointmentReminder } from "./message-formatters";
import { defaultZaloSend, type ZaloSendFn } from "./zalo-delivery";

const SVC = "workflow:appointment-reminder";

export async function handleAppointmentReminder(
  event:    WorkflowEventWithPatient,
  zaloSend: ZaloSendFn = defaultZaloSend,
): Promise<void> {
  await markEventRunning(event.id);

  try {
    const payload = parseEventPayload("appointment_reminder", event.payload);

    // Fetch fresh next_exam_date from DB in case prescription was updated
    const prescRes = await query<{ next_exam_date_unix: number | null }>(
      "SELECT next_exam_date_unix FROM vietmis_prescriptions WHERE prescription_code = $1",
      [event.prescription_code],
    );
    const nextExamUnix = prescRes.rows[0]?.next_exam_date_unix
      ?? payload.next_exam_date_unix;

    if (!nextExamUnix) {
      await markEventFailed(event.id, "missing next_exam_date_unix");
      logger.warn(SVC, `${event.id} failed: no exam date for ${event.prescription_code}`);
      return;
    }

    const text  = formatAppointmentReminder(event.client_full_name, nextExamUnix);
    const msgId = await zaloSend(
      event.client_zalo_contact_id,
      event.client_phone_normalized,
      text,
    );

    if (msgId === null) {
      logger.warn(SVC, `${event.id} skipped: no contact info for patient_id=${event.patient_id}`);
      await markEventFailed(event.id, "no zalo contact or phone");
      return;
    }

    await markEventDone(event.id);
    logger.info(SVC, `${event.id} done — reminder sent`, { msgId });

    // Schedule post_checkup: next_exam_date + 3 days
    const postCheckupAt = new Date((nextExamUnix + 3 * 86400) * 1000);
    await createWorkflowEvent({
      workflowId:       event.workflow_id,
      prescriptionCode: event.prescription_code,
      eventType:        "post_checkup",
      payload:          {},
      scheduledAt:      postCheckupAt,
    });

    logger.info(SVC, `${event.id} post_checkup scheduled`, {
      scheduledAt: postCheckupAt.toISOString(),
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await markEventFailed(event.id, error);
    logger.error(SVC, `${event.id} failed: ${error}`);
  }
}
```

---

## Task 11: Create Post-Checkup Handler

**Files:**
- Create: `backend/src/services/workflows/handle-post-checkup.ts`

- [ ] **Step 1: Write the handler**

```typescript
/**
 * handle-post-checkup.ts — Fires a post_checkup event.
 *
 * Respects the workflow_post_exam_enabled config flag.
 * When disabled: marks the event skipped (no message sent).
 * When enabled:  sends a follow-up message and marks done.
 * This is the final event in a prescription cycle — no next event is created.
 */

import { query }                  from "../../db/client";
import { logger }                 from "../../shared/logger";
import {
  markEventRunning,
  markEventDone,
  markEventFailed,
  markEventSkipped,
}                                 from "../../shared/db/workflows";
import type { WorkflowEventWithPatient } from "../../shared/db/workflows";
import { formatPostCheckup }      from "./message-formatters";
import { defaultZaloSend, type ZaloSendFn } from "./zalo-delivery";

const SVC = "workflow:post-checkup";

export async function handlePostCheckup(
  event:   WorkflowEventWithPatient,
  opts: {
    enabled:  boolean;       // from workflow_post_exam_enabled config
    zaloSend?: ZaloSendFn;
  },
): Promise<void> {
  const zaloSend = opts.zaloSend ?? defaultZaloSend;

  await markEventRunning(event.id);

  if (!opts.enabled) {
    await markEventSkipped(event.id);
    logger.info(SVC, `${event.id} skipped — post_checkup disabled via config`);
    return;
  }

  try {
    const text  = formatPostCheckup(event.client_full_name);
    const msgId = await zaloSend(
      event.client_zalo_contact_id,
      event.client_phone_normalized,
      text,
    );

    if (msgId === null) {
      logger.warn(SVC, `${event.id} skipped: no contact info for patient_id=${event.patient_id}`);
      await markEventFailed(event.id, "no zalo contact or phone");
      return;
    }

    await markEventDone(event.id);
    logger.info(SVC, `${event.id} done — post-checkup sent, cycle complete`, { msgId });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await markEventFailed(event.id, error);
    logger.error(SVC, `${event.id} failed: ${error}`);
  }
}
```

---

## Task 12: Create Workflow Orchestrator

**Files:**
- Create: `backend/src/services/workflows/run-workflow.ts`
- Delete: `backend/src/services/workflows/post-exam.ts` (replaced by the four files above)

- [ ] **Step 1: Write run-workflow.ts**

```typescript
/**
 * run-workflow.ts — Workflow runners called by scheduler cron jobs.
 *
 * Three per-type runners (called by scheduler on their respective cron schedules):
 *   runPendingPrescriptionDeliveries() — called by incremental-prescription-refresh
 *   runPendingAppointmentReminders()  — called by cron-reminder-check (daily 6AM VN)
 *   runPendingPostCheckups()          — called by cron-post-exam-check (daily 7PM VN)
 *
 * Manual trigger (admin command + tests):
 *   runWorkflowForPrescription(prescriptionCode, opts) — fires all pending events immediately
 */

import { query }                        from "../../db/client";
import { logger }                       from "../../shared/logger";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  hasWorkflowEvent,
  supersedePendingEvents,
  getPendingEvents,
}                                       from "../../shared/db/workflows";
import { handlePrescriptionDelivery }   from "./handle-prescription-delivery";
import { handleAppointmentReminder }    from "./handle-appointment-reminder";
import { handlePostCheckup }            from "./handle-post-checkup";
import type { ZaloSendFn }              from "./zalo-delivery";

const SVC = "workflow:run";

// ── Helpers ───────────────────────────────────────────────────────────────────

async function getPrescriptionInfo(
  prescriptionCode: string,
): Promise<{ patientCode: string; clientId: string; nextExamDateUnix: number | null } | null> {
  const res = await query<{
    patient_code: string;
    client_id:    string | null;
    next_exam_date_unix: number | null;
  }>(
    `SELECT vp.patient_code, vpa.client_id, vp.next_exam_date_unix
       FROM vietmis_prescriptions vp
       JOIN vietmis_patients vpa ON vpa.patient_code = vp.patient_code
      WHERE vp.prescription_code = $1`,
    [prescriptionCode],
  );
  const row = res.rows[0];
  if (!row || !row.client_id) return null;
  return {
    patientCode:       row.patient_code,
    clientId:          row.client_id,
    nextExamDateUnix:  row.next_exam_date_unix,
  };
}

// ── Per-type runners (called by scheduler cron jobs) ─────────────────────────

export async function runPendingPrescriptionDeliveries(
  opts: { zaloSend?: ZaloSendFn } = {},
): Promise<{ processed: number; failed: number }> {
  const events = await getPendingEvents("prescription_delivery", { byDate: new Date() });
  const summary = { processed: 0, failed: 0 };
  if (events.length === 0) return summary;

  logger.info(SVC, `Processing ${events.length} pending prescription_delivery event(s)`);
  for (const event of events) {
    try {
      await handlePrescriptionDelivery(event, opts.zaloSend);
      summary.processed++;
    } catch (err) {
      summary.failed++;
      logger.error(SVC, `prescription_delivery ${event.id} unhandled error`, { err: String(err) });
    }
  }
  return summary;
}

export async function runPendingAppointmentReminders(
  opts: { zaloSend?: ZaloSendFn } = {},
): Promise<{ processed: number; failed: number }> {
  const events = await getPendingEvents("appointment_reminder", { byDate: new Date() });
  const summary = { processed: 0, failed: 0 };
  if (events.length === 0) return summary;

  logger.info(SVC, `Processing ${events.length} pending appointment_reminder event(s)`);
  for (const event of events) {
    try {
      await handleAppointmentReminder(event, opts.zaloSend);
      summary.processed++;
    } catch (err) {
      summary.failed++;
      logger.error(SVC, `appointment_reminder ${event.id} unhandled error`, { err: String(err) });
    }
  }
  return summary;
}

export async function runPendingPostCheckups(
  opts: { enabled: boolean; zaloSend?: ZaloSendFn } = { enabled: true },
): Promise<{ processed: number; failed: number }> {
  const events = await getPendingEvents("post_checkup", { byDate: new Date() });
  const summary = { processed: 0, failed: 0 };
  if (events.length === 0) return summary;

  logger.info(SVC, `Processing ${events.length} pending post_checkup event(s)`);
  for (const event of events) {
    try {
      await handlePostCheckup(event, { enabled: opts.enabled, zaloSend: opts.zaloSend });
      summary.processed++;
    } catch (err) {
      summary.failed++;
      logger.error(SVC, `post_checkup ${event.id} unhandled error`, { err: String(err) });
    }
  }
  return summary;
}

// ── Manual trigger — fires all pending events for a prescription immediately ─

export async function runWorkflowForPrescription(
  prescriptionCode: string,
  opts: { zaloSend?: ZaloSendFn; postCheckupEnabled?: boolean } = {},
): Promise<{ ok: boolean; error?: string }> {
  const info = await getPrescriptionInfo(prescriptionCode);
  if (!info) {
    return { ok: false, error: `Prescription ${prescriptionCode} not found or has no client link` };
  }

  const workflowId = await upsertPatientWorkflow({
    patientId:   info.clientId,
    patientCode: info.patientCode,
  });

  // Skip old pending events from previous prescription codes
  const skipped = await supersedePendingEvents(workflowId, prescriptionCode);
  if (skipped > 0) {
    logger.info(SVC, `Superseded ${skipped} stale event(s) for workflow ${workflowId}`);
  }

  // Create prescription_delivery if it doesn't exist yet
  const alreadyExists = await hasWorkflowEvent(workflowId, prescriptionCode, "prescription_delivery");
  if (!alreadyExists) {
    await createWorkflowEvent({
      workflowId,
      prescriptionCode,
      eventType:   "prescription_delivery",
      payload:     { next_exam_date_unix: info.nextExamDateUnix },
      scheduledAt: new Date(), // fire immediately
    });
  }

  // Fire all pending events for this prescription code regardless of schedule
  const allPending = await getPendingEvents("prescription_delivery", { ignoreSchedule: true });
  const mine = allPending.filter((e) => e.prescription_code === prescriptionCode);

  for (const event of mine) {
    await handlePrescriptionDelivery(event, opts.zaloSend);
  }

  const reminderPending = await getPendingEvents("appointment_reminder", { ignoreSchedule: true });
  for (const event of reminderPending.filter((e) => e.prescription_code === prescriptionCode)) {
    await handleAppointmentReminder(event, opts.zaloSend);
  }

  const postCheckupPending = await getPendingEvents("post_checkup", { ignoreSchedule: true });
  for (const event of postCheckupPending.filter((e) => e.prescription_code === prescriptionCode)) {
    await handlePostCheckup(event, {
      enabled:  opts.postCheckupEnabled ?? true,
      zaloSend: opts.zaloSend,
    });
  }

  return { ok: true };
}
```

- [ ] **Step 2: Delete post-exam.ts**

```bash
rm backend/src/services/workflows/post-exam.ts
```

---

## Task 13: Update Incremental Prescription Refresh

**Files:**
- Modify: `backend/src/services/scheduler/incremental-prescription-refresh.ts`

- [ ] **Step 1: Replace the import section and `ensurePostExamWorkflow`**

Remove:
```typescript
import { createWorkflow } from "../../shared/db/workflows";
```

Add:
```typescript
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  hasWorkflowEvent,
  supersedePendingEvents,
}                          from "../../shared/db/workflows";
import { runPendingPrescriptionDeliveries } from "../workflows/run-workflow";
```

- [ ] **Step 2: Replace `ensurePostExamWorkflow` with new logic**

Remove the `ensurePostExamWorkflow` function entirely and replace the call site at the bottom of the loop:

Old call:
```typescript
await ensurePostExamWorkflow(patientLink.client_id, prescriptionCode);
```

Replace with:
```typescript
// Upsert patient workflow (one row per patient)
const workflowId = await upsertPatientWorkflow({
  patientId:   patientLink.client_id,
  patientCode,
});

// Skip old pending events from previous cycles
await supersedePendingEvents(workflowId, prescriptionCode);

// Create prescription_delivery event if not already registered
const alreadyExists = await hasWorkflowEvent(
  workflowId, prescriptionCode, "prescription_delivery",
);
if (!alreadyExists) {
  await createWorkflowEvent({
    workflowId,
    prescriptionCode,
    eventType:   "prescription_delivery",
    payload:     { next_exam_date_unix: row.nextExamDateUnix ?? null },
    scheduledAt: new Date(Date.now() + 10 * 60 * 1000), // +10 min
  });
  logger.info(SVC, `prescription_delivery event created for ${prescriptionCode}`);
}
```

- [ ] **Step 3: Fire due delivery events at the end of the function**

Just before the final `return summary;` line, add:

```typescript
// Fire any prescription_delivery events that are now due (covers the +10 min events
// from previous runs that have since matured)
const deliverySummary = await runPendingPrescriptionDeliveries();
if (deliverySummary.processed > 0) {
  logger.info(SVC, "prescription deliveries fired", deliverySummary);
}
```

- [ ] **Step 4: Fix the `row.nextExamDateUnix` reference**

The `row` variable is a `CrawlerPrescriptionListRow`. Check what field holds the revisit date. From the schema type:

```typescript
// CrawlerPrescriptionListRow has:
revisitDateRaw: string;  // "DD/MM/YYYY" or ""
// No nextExamDateUnix directly on the row
```

Instead, fetch from `vietmis_prescriptions` after sync:

Replace `row.nextExamDateUnix ?? null` with a DB lookup:

```typescript
const prescRow = await query<{ next_exam_date_unix: number | null }>(
  "SELECT next_exam_date_unix FROM vietmis_prescriptions WHERE prescription_code = $1",
  [prescriptionCode],
);
const nextExamDateUnix = prescRow.rows[0]?.next_exam_date_unix ?? null;
```

Then use `nextExamDateUnix` in the `createWorkflowEvent` payload call.

- [ ] **Step 5: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: 0 errors.

---

## Task 14: Implement Scheduler Stubs

**Files:**
- Modify: `backend/src/services/scheduler/scheduler.ts`

- [ ] **Step 1: Add new imports**

After the existing `runPostExamWorkflows` import line, replace it:

Remove:
```typescript
import { runPostExamWorkflows }          from "../workflows/post-exam";
```

Add:
```typescript
import {
  runPendingAppointmentReminders,
  runPendingPostCheckups,
}                                        from "../workflows/run-workflow";
```

- [ ] **Step 2: Implement `cron-reminder-check`**

Replace the TODO stub (lines ~178-187):

```typescript
  // ── 3. reminder-check: daily Zalo appointment reminders (06:00 VN) ───────────
  cron.schedule(cronConfig.reminderCheckSchedule, () => {
    const job: JobName = "cron-reminder-check";
    tryAcquire(job, "cron_reminder_check").then((ok) => {
      if (!ok) return;
      runService("cron:reminder-check", async () => {
        const summary = await runPendingAppointmentReminders();
        logger.info(SVC, "reminder-check complete", summary);
      }).finally(() => releaseJob(job));
    });
  });
```

- [ ] **Step 3: Implement `cron-post-exam-check`**

Replace the existing `cron-post-exam-check` block (lines ~189-197):

```typescript
  // ── 4. post-exam-check: daily post-examination follow-ups (19:00 VN) ─────────
  cron.schedule(cronConfig.postExamCheckSchedule, () => {
    const job: JobName = "cron-post-exam-check";
    tryAcquire(job, "cron_post_exam_check").then((ok) => {
      if (!ok) return;
      runService("cron:post-exam-check", async () => {
        const enabled = await isEnabled("workflow_post_exam_enabled");
        const summary = await runPendingPostCheckups({ enabled });
        logger.info(SVC, "post-exam-check complete", summary);
      }).finally(() => releaseJob(job));
    });
  });
```

- [ ] **Step 4: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: 0 errors.

---

## Task 15: Add Daily Maintenance Phase 3

**Files:**
- Modify: `backend/src/services/scheduler/daily-maintenance.ts`

- [ ] **Step 1: Add import**

Add after existing imports:

```typescript
import { skipOrphanedPendingEvents } from "../../shared/db/workflows";
```

- [ ] **Step 2: Add Phase 3 at the end of `runDailyMaintenance`**

Find the return statement in `runDailyMaintenance` and add before it:

```typescript
  // ── Phase 3: Skip orphaned pending events ────────────────────────────────
  // Safety net: marks pending events as skipped when their prescription_code
  // is no longer the most recent for their patient (supersession miss catch).
  const orphanCount = await skipOrphanedPendingEvents();
  if (orphanCount > 0) {
    logger.info(SVC, `Phase 3: skipped ${orphanCount} orphaned pending event(s)`);
  } else {
    logger.info(SVC, "Phase 3: no orphaned events found");
  }
```

---

## Task 16: Add Zalo Admin Command

**Files:**
- Modify: `backend/src/services/zalo/webhook.ts`

- [ ] **Step 1: Add import**

Add near the top with other service imports:

```typescript
import { runWorkflowForPrescription, runPendingPostCheckups } from "../workflows/run-workflow";
```

- [ ] **Step 2: Add `/workflow` command handler**

Find where admin commands are dispatched and add:

```typescript
// /workflow post-exam run [prescriptionCode?]
if (withoutSlash.startsWith("workflow post-exam run")) {
  const prescCode = args.trim() || null;
  if (prescCode) {
    // Manual trigger for a specific prescription
    const result = await runWorkflowForPrescription(prescCode);
    if (!result.ok) {
      await sendText(zaloUserId, `workflow error: ${result.error ?? "unknown"}`);
    } else {
      await sendText(zaloUserId, `workflow triggered for ${prescCode}`);
    }
  } else {
    // Run all due post-checkup events (same as cron)
    // TODO: read enabled flag from DB once isEnabled() is accessible here
    const summary = await runPendingPostCheckups({ enabled: true });
    await sendText(zaloUserId, `post-exam run: ${summary.processed} processed, ${summary.failed} failed`);
  }
  return;
}
```

Note: adapt the exact command dispatch pattern to match what's already in `webhook.ts` (check how existing `/crawl debug` is dispatched).

---

## Task 17: Write Test Suite

**Files:**
- Create: `backend/src/services/workflows/__tests__/run-workflow-cycle-test.ts`

- [ ] **Step 1: Create the test file**

```typescript
/**
 * Integration tests for patient workflow event cycle.
 *
 * Requires: clinic_test DB (npm run db:init:test + npm run migrate:workflow:test)
 * Run: npm run test:workflow:cycle
 *
 * Tests all stages of the cycle with mock Zalo delivery and fast-forwarded scheduling.
 * Safety guard: exits if DB_NAME !== 'clinic_test'.
 */

import { query, closePool }                  from "../../../db/client";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  hasWorkflowEvent,
  supersedePendingEvents,
  getPendingEvents,
  skipOrphanedPendingEvents,
}                                            from "../../../shared/db/workflows";
import { handlePrescriptionDelivery }        from "../handle-prescription-delivery";
import { handleAppointmentReminder }         from "../handle-appointment-reminder";
import { handlePostCheckup }                 from "../handle-post-checkup";
import { runWorkflowForPrescription }        from "../run-workflow";
import { createMockZaloSend }                from "../zalo-delivery";

// ── Safety guard ──────────────────────────────────────────────────────────────

const dbName = process.env["DB_NAME"] ?? "clinic";
if (dbName !== "clinic_test") {
  console.error(`ABORT: DB_NAME=${dbName}. Run with cross-env DB_NAME=clinic_test`);
  process.exit(1);
}

// ── Test infrastructure ───────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function assert(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    console.log(`  PASS ✓  ${label}`);
    passed++;
  } else {
    console.error(`  FAIL ✗  ${label}${detail ? " — " + detail : ""}`);
    failed++;
  }
}

// ── Mock data constants ───────────────────────────────────────────────────────

const TEST_CLIENT_ID    = "01960000-0000-7000-0000-000099000099";
const TEST_PATIENT_CODE = "BN990101999";
const TEST_PRESC_CODE   = "DT990101001";
const TEST_PRESC_CODE2  = "DT990101002";
const TEST_PHONE        = "+84900000000";

// next_exam_date = 7 days from a fixed baseline (for deterministic tests)
const BASELINE_UNIX     = Math.floor(new Date("2026-06-01T00:00:00Z").getTime() / 1000);
const NEXT_EXAM_UNIX    = BASELINE_UNIX + 7 * 86400; // June 8

// ── Seed / cleanup ────────────────────────────────────────────────────────────

async function seed(): Promise<void> {
  // client
  await query(
    `INSERT INTO clients (id, full_name, phone_normalized, tags, created_at, updated_at)
     VALUES ($1, 'Test Workflow Patient', $2, '{}', NOW(), NOW())
     ON CONFLICT (id) DO NOTHING`,
    [TEST_CLIENT_ID, TEST_PHONE],
  );
  // vietmis_patient (patient_code)
  await query(
    `INSERT INTO vietmis_patients (patient_code, name, client_id, created_at, updated_at)
     VALUES ($1, 'Test Workflow Patient', $2, NOW(), NOW())
     ON CONFLICT (patient_code) DO NOTHING`,
    [TEST_PATIENT_CODE, TEST_CLIENT_ID],
  );
  // vietmis_prescription (provides next_exam_date_unix)
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, next_exam_date_unix, created_at_unix)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (prescription_code) DO NOTHING`,
    [TEST_PRESC_CODE, TEST_PATIENT_CODE, NEXT_EXAM_UNIX, BASELINE_UNIX],
  );
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, next_exam_date_unix, created_at_unix)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (prescription_code) DO NOTHING`,
    [TEST_PRESC_CODE2, TEST_PATIENT_CODE, NEXT_EXAM_UNIX + 14 * 86400, BASELINE_UNIX + 7 * 86400],
  );
  // medicine for TEST_PRESC_CODE
  await query(
    `INSERT INTO vietmis_prescription_medicines
       (prescription_code, sort_order, name, quantity, unit, usage)
     VALUES ($1, 0, 'Paracetamol 500mg', 20, 'viên', '2 viên/ngày')
     ON CONFLICT (prescription_code, sort_order) DO NOTHING`,
    [TEST_PRESC_CODE],
  );
}

async function cleanup(): Promise<void> {
  await query("DELETE FROM patient_workflow_events WHERE workflow_id IN (SELECT id FROM patient_workflows WHERE patient_code = $1)", [TEST_PATIENT_CODE]);
  await query("DELETE FROM patient_workflows WHERE patient_code = $1", [TEST_PATIENT_CODE]);
  await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code IN ($1, $2)", [TEST_PRESC_CODE, TEST_PRESC_CODE2]);
  await query("DELETE FROM vietmis_prescriptions WHERE patient_code = $1", [TEST_PATIENT_CODE]);
  await query("DELETE FROM vietmis_patients WHERE patient_code = $1", [TEST_PATIENT_CODE]);
  await query("DELETE FROM clients WHERE id = $1", [TEST_CLIENT_ID]);
}

// ── Helper: back-date an event's scheduled_at so it's "due now" ──────────────

async function setEventDue(eventId: string): Promise<void> {
  await query(
    "UPDATE patient_workflow_events SET scheduled_at = NOW() - INTERVAL '1 minute' WHERE id = $1",
    [eventId],
  );
}

// ── Test 1: Full prescription cycle ──────────────────────────────────────────

async function testFullCycle(): Promise<void> {
  console.log("\n[Test 1: Full prescription cycle]");
  const sent: Array<{ to: string | null; text: string }> = [];
  const mockZalo = createMockZaloSend(sent);

  // 1a. Upsert workflow + create prescription_delivery event
  const workflowId = await upsertPatientWorkflow({
    patientId:   TEST_CLIENT_ID,
    patientCode: TEST_PATIENT_CODE,
  });
  assert("workflow row created", typeof workflowId === "string" && workflowId.length > 0);

  await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,
    eventType:        "prescription_delivery",
    payload:          { next_exam_date_unix: NEXT_EXAM_UNIX },
    scheduledAt:      new Date(), // immediately due
  });

  const deliveryEvents = await getPendingEvents("prescription_delivery", { byDate: new Date() });
  const mine = deliveryEvents.find((e) => e.prescription_code === TEST_PRESC_CODE);
  assert("prescription_delivery event pending", mine !== undefined);

  // 1b. Fire prescription_delivery
  await handlePrescriptionDelivery(mine!, mockZalo);
  assert("Zalo mock called once (medicine list)", sent.length === 1);
  assert("message contains prescription code", sent[0]!.text.includes(TEST_PRESC_CODE));

  const deliveryDone = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE id = $1", [mine!.id],
  );
  assert("prescription_delivery status=done", deliveryDone.rows[0]?.status === "done");

  // 1c. appointment_reminder should now exist (scheduled for next_exam - 1 day)
  const hasReminder = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "appointment_reminder");
  assert("appointment_reminder event created", hasReminder);

  // 1d. Fast-forward: back-date the reminder event and fire it
  const reminderRow = await query<{ id: string }>(
    "SELECT id FROM patient_workflow_events WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='appointment_reminder'",
    [workflowId, TEST_PRESC_CODE],
  );
  await setEventDue(reminderRow.rows[0]!.id);

  const reminderEvents = await getPendingEvents("appointment_reminder", { byDate: new Date() });
  const myReminder = reminderEvents.find((e) => e.prescription_code === TEST_PRESC_CODE);
  assert("appointment_reminder event due", myReminder !== undefined);

  sent.length = 0;
  await handleAppointmentReminder(myReminder!, mockZalo);
  assert("Zalo mock called once (reminder)", sent.length === 1);
  assert("reminder text mentions date", sent[0]!.text.includes("tái khám"));

  const reminderDone = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE id = $1", [myReminder!.id],
  );
  assert("appointment_reminder status=done", reminderDone.rows[0]?.status === "done");

  // 1e. post_checkup should now exist
  const hasCheckup = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "post_checkup");
  assert("post_checkup event created", hasCheckup);

  // 1f. Fast-forward and fire post_checkup
  const checkupRow = await query<{ id: string }>(
    "SELECT id FROM patient_workflow_events WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='post_checkup'",
    [workflowId, TEST_PRESC_CODE],
  );
  await setEventDue(checkupRow.rows[0]!.id);

  const checkupEvents = await getPendingEvents("post_checkup", { byDate: new Date() });
  const myCheckup = checkupEvents.find((e) => e.prescription_code === TEST_PRESC_CODE);
  assert("post_checkup event due", myCheckup !== undefined);

  sent.length = 0;
  await handlePostCheckup(myCheckup!, { enabled: true, zaloSend: mockZalo });
  assert("Zalo mock called once (post-checkup)", sent.length === 1);

  const checkupDone = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE id = $1", [myCheckup!.id],
  );
  assert("post_checkup status=done", checkupDone.rows[0]?.status === "done");

  console.log("  Cycle complete.");
}

// ── Test 2: Supersession ──────────────────────────────────────────────────────

async function testSupersession(): Promise<void> {
  console.log("\n[Test 2: Supersession — new prescription cancels old pending events]");

  const workflowId = await upsertPatientWorkflow({
    patientId:   TEST_CLIENT_ID,
    patientCode: TEST_PATIENT_CODE,
  });

  // Create a stale pending reminder for P1
  await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,
    eventType:        "appointment_reminder",
    payload:          { next_exam_date_unix: NEXT_EXAM_UNIX },
    scheduledAt:      new Date(NEXT_EXAM_UNIX * 1000), // far future
  });

  // New prescription P2 arrives — supersede
  const skipped = await supersedePendingEvents(workflowId, TEST_PRESC_CODE2);
  assert("at least one event superseded", skipped >= 1, `skipped=${skipped}`);

  const staleRow = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='appointment_reminder'",
    [workflowId, TEST_PRESC_CODE],
  );
  assert("old appointment_reminder status=skipped", staleRow.rows[0]?.status === "skipped");
}

// ── Test 3: Disabled post-exam ────────────────────────────────────────────────

async function testDisabledPostExam(): Promise<void> {
  console.log("\n[Test 3: Disabled post-exam — events skipped not sent]");
  const sent: Array<{ to: string | null; text: string }> = [];
  const mockZalo = createMockZaloSend(sent);

  const workflowId = await upsertPatientWorkflow({
    patientId:   TEST_CLIENT_ID,
    patientCode: TEST_PATIENT_CODE,
  });

  await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,
    eventType:        "post_checkup",
    payload:          {},
    scheduledAt:      new Date(),
  });

  const events = await getPendingEvents("post_checkup", { byDate: new Date() });
  const mine   = events.find((e) => e.prescription_code === TEST_PRESC_CODE);
  assert("post_checkup event found", mine !== undefined);

  await handlePostCheckup(mine!, { enabled: false, zaloSend: mockZalo });
  assert("Zalo mock NOT called when disabled", sent.length === 0);

  const row = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE id = $1", [mine!.id],
  );
  assert("post_checkup status=skipped", row.rows[0]?.status === "skipped");
}

// ── Test 4: Null next_exam_date ───────────────────────────────────────────────

async function testNullExamDate(): Promise<void> {
  console.log("\n[Test 4: Null next_exam_date — cycle stops after delivery]");
  const sent: Array<{ to: string | null; text: string }> = [];
  const mockZalo = createMockZaloSend(sent);

  const workflowId = await upsertPatientWorkflow({
    patientId:   TEST_CLIENT_ID,
    patientCode: TEST_PATIENT_CODE,
  });

  await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,
    eventType:        "prescription_delivery",
    payload:          { next_exam_date_unix: null }, // no exam date
    scheduledAt:      new Date(),
  });

  const events = await getPendingEvents("prescription_delivery", { byDate: new Date() });
  const mine   = events.find((e) => e.prescription_code === TEST_PRESC_CODE);
  assert("prescription_delivery event found", mine !== undefined);

  await handlePrescriptionDelivery(mine!, mockZalo);
  assert("Zalo mock called (medicine list sent)", sent.length === 1);

  const noReminder = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "appointment_reminder");
  assert("appointment_reminder NOT created when no exam date", !noReminder);
}

// ── Test 5: Manual trigger ────────────────────────────────────────────────────

async function testManualTrigger(): Promise<void> {
  console.log("\n[Test 5: runWorkflowForPrescription — manual trigger]");
  const sent: Array<{ to: string | null; text: string }> = [];
  const mockZalo = createMockZaloSend(sent);

  const result = await runWorkflowForPrescription(TEST_PRESC_CODE, {
    zaloSend: mockZalo,
    postCheckupEnabled: false,
  });
  assert("manual trigger returns ok", result.ok === true, result.error);
  assert("Zalo mock called at least once (medicine list)", sent.length >= 1);

  const workflowRow = await query<{ id: string }>(
    "SELECT id FROM patient_workflows WHERE patient_code = $1", [TEST_PATIENT_CODE],
  );
  assert("patient_workflows row exists", workflowRow.rows.length > 0);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`=== Patient workflow cycle tests (DB: ${dbName}) ===`);

  await cleanup();
  await seed();

  try {
    await testFullCycle();
    await cleanup(); await seed();

    await testSupersession();
    await cleanup(); await seed();

    await testDisabledPostExam();
    await cleanup(); await seed();

    await testNullExamDate();
    await cleanup(); await seed();

    await testManualTrigger();
  } finally {
    await cleanup();
    await closePool();
  }

  console.log(`\n${"─".repeat(50)}`);
  console.log(`Results: ${passed} passed, ${failed} failed`);

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Test runner error:", err);
  process.exit(1);
});
```

---

## Task 18: Add npm Scripts and Final Typecheck

**Files:**
- Modify: `backend/package.json`

- [ ] **Step 1: Add test script and migration script to package.json**

Add these entries to the `"scripts"` section:

```json
"migrate:workflow:test": "cross-env DB_NAME=clinic_test tsx --env-file=../.env src/db/migrate-workflow-rewrite.ts",
"test:workflow:cycle": "cross-env DB_NAME=clinic_test tsx --env-file=../.env src/services/workflows/__tests__/run-workflow-cycle-test.ts",
```

- [ ] **Step 2: Run the migration on clinic_test**

```bash
cd backend && npm run migrate:workflow:test
```

Expected: migration complete with no errors.

- [ ] **Step 3: Run the test suite**

```bash
cd backend && npm run test:workflow:cycle
```

Expected output:
```
=== Patient workflow cycle tests (DB: clinic_test) ===

[Test 1: Full prescription cycle]
  PASS ✓  workflow row created
  PASS ✓  prescription_delivery event pending
  PASS ✓  Zalo mock called once (medicine list)
  PASS ✓  message contains prescription code
  PASS ✓  prescription_delivery status=done
  PASS ✓  appointment_reminder event created
  PASS ✓  appointment_reminder event due
  PASS ✓  Zalo mock called once (reminder)
  PASS ✓  reminder text mentions date
  PASS ✓  appointment_reminder status=done
  PASS ✓  post_checkup event created
  PASS ✓  post_checkup event due
  PASS ✓  Zalo mock called once (post-checkup)
  PASS ✓  post_checkup status=done
  Cycle complete.

[Test 2: Supersession — new prescription cancels old pending events]
  PASS ✓  at least one event superseded
  PASS ✓  old appointment_reminder status=skipped

[Test 3: Disabled post-exam — events skipped not sent]
  PASS ✓  post_checkup event found
  PASS ✓  Zalo mock NOT called when disabled
  PASS ✓  post_checkup status=skipped

[Test 4: Null next_exam_date — cycle stops after delivery]
  PASS ✓  prescription_delivery event found
  PASS ✓  Zalo mock called (medicine list sent)
  PASS ✓  appointment_reminder NOT created when no exam date

[Test 5: runWorkflowForPrescription — manual trigger]
  PASS ✓  manual trigger returns ok
  PASS ✓  Zalo mock called at least once (medicine list)
  PASS ✓  patient_workflows row exists

──────────────────────────────────────────────────
Results: 25 passed, 0 failed
```

- [ ] **Step 4: Final type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: 0 errors.

- [ ] **Step 5: Commit**

```bash
cd backend && git add \
  src/db/schema.sql \
  src/db/migrate-workflow-rewrite.ts \
  src/shared/schema.ts \
  src/shared/db/workflows.ts \
  config/clinic-config.prod.json \
  src/services/workflows/event-schemas.ts \
  src/services/workflows/message-formatters.ts \
  src/services/workflows/zalo-delivery.ts \
  src/services/workflows/handle-prescription-delivery.ts \
  src/services/workflows/handle-appointment-reminder.ts \
  src/services/workflows/handle-post-checkup.ts \
  src/services/workflows/run-workflow.ts \
  src/services/scheduler/incremental-prescription-refresh.ts \
  src/services/scheduler/scheduler.ts \
  src/services/scheduler/daily-maintenance.ts \
  src/services/zalo/webhook.ts \
  src/services/workflows/__tests__/run-workflow-cycle-test.ts \
  package.json
git rm src/services/workflows/post-exam.ts
git commit -m "feat: patient-centric workflow with event log and reminder cron jobs"
```

---

## Self-Review Checklist

- [x] **Schema:** `patient_workflows` (one per patient) + `patient_workflow_events` (log) — covered Task 1-2
- [x] **Types:** `PatientWorkflow` rewritten, `PatientWorkflowEvent` added, `WorkflowEventStatus`, `WorkflowEventType` — Task 3
- [x] **Config:** 6AM/7PM VN cron times, `workflow_post_exam_enabled` — Task 4
- [x] **Supersession (inline):** `supersedePendingEvents()` called in incremental-refresh — Task 13
- [x] **Supersession (safety net):** `skipOrphanedPendingEvents()` in daily-maintenance Phase 3 — Task 15
- [x] **Null next_exam_date:** handler logs warning, does not create appointment_reminder — Task 9, Test 4
- [x] **Disabled post-exam:** marks skipped, no Zalo call — Task 11, Test 3
- [x] **Admin command `/workflow post-exam run`:** Task 16
- [x] **Manual trigger `runWorkflowForPrescription`:** Task 12, Test 5
- [x] **All 5 test scenarios:** full cycle, supersession, disabled, null date, manual trigger — Task 17
- [x] **Mock Zalo with TODO:** `createMockZaloSend` in `zalo-delivery.ts`, real `defaultZaloSend` is TODO until OA number confirmed — Task 8
