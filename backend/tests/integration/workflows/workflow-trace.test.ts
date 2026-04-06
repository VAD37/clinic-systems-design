/**
 * Live trace test — seeds a test prescription, runs all 3 workflow stages
 * with console output. Uses real 20s delay for stage 1, fast-forwards stages 2-3.
 *
 * Migrated from: src/services/workflows/__tests__/run-workflow-trace-test.ts
 * Run: npx vitest run tests/integration/workflows/workflow-trace.test.ts
 */

import { describe, test, expect, afterAll } from "vitest";
import { query, closePool } from "../../setup/helpers";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  supersedePendingEvents,
} from "../../../src/shared/db/workflows";
import { handlePrescriptionDelivery } from "../../../src/services/workflows/handle-prescription-delivery";
import { handleAppointmentReminder }  from "../../../src/services/workflows/handle-appointment-reminder";
import { handlePostCheckup }          from "../../../src/services/workflows/handle-post-checkup";
import type { WorkflowEventWithPatient } from "../../../src/shared/db/workflows";
import type { ZaloSendFn }              from "../../../src/services/workflows/zalo-delivery";

// ── Configuration ─────────────────────────────────────────────────────────────

const MY_PHONE           = "+84900000000";
const NEXT_EXAM_DAYS     = 30;
const DELIVERY_DELAY_SEC = 20;
const POLL_INTERVAL_MS   = 2000;

const TRACE_CLIENT_ID    = "01960000-0000-7000-0000-000099000042";
const TRACE_PATIENT_CODE = "BN990401042";

const RUN_SUFFIX       = Date.now().toString().slice(-6);
const TRACE_PRESC_CODE = `DT9904${RUN_SUFFIX}`;

const NOW_DATE       = new Date();
const NEXT_EXAM_DATE = new Date(Date.now() + NEXT_EXAM_DAYS * 86400_000);
const NEXT_EXAM_ISO  = NEXT_EXAM_DATE.toISOString();

// ── Console Zalo sender — prints full message, returns fake msg ID ────────────

const consoleSend: ZaloSendFn = async (zaloContactId, phone, text) => {
  const to = zaloContactId ?? phone ?? "NO_CONTACT";
  console.log("");
  console.log("┌─ ZALO MESSAGE ─────────────────────────────────────────────");
  console.log(`│ To: ${to}`);
  console.log("│");
  for (const line of text.split("\n")) {
    console.log(`│ ${line}`);
  }
  console.log("└────────────────────────────────────────────────────────────");
  console.log("");
  return `trace-msg-${Date.now()}`;
};

// ── Seed ──────────────────────────────────────────────────────────────────────

async function seed(): Promise<void> {
  await query(
    `INSERT INTO clients
       (id, patient_code, full_name, phone_normalized, tags, created_at, updated_at)
     VALUES ($1, $2, 'Trace Patient (dev)', $3, '{}', NOW(), NOW())
     ON CONFLICT (id) DO NOTHING`,
    [TRACE_CLIENT_ID, TRACE_PATIENT_CODE, MY_PHONE],
  );

  await query(
    `INSERT INTO vietmis_patients (patient_code, full_name, client_id)
     VALUES ($1, 'Trace Patient (dev)', $2)
     ON CONFLICT (patient_code) DO NOTHING`,
    [TRACE_PATIENT_CODE, TRACE_CLIENT_ID],
  );

  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, next_exam_date_at, created_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (prescription_code) DO NOTHING`,
    [TRACE_PRESC_CODE, TRACE_PATIENT_CODE, NEXT_EXAM_DATE, NOW_DATE],
  );

  const medicines: Array<[string, number, string, string]> = [
    ["Meloxicam 7.5mg",   10, "viên", "1 viên/ngày sau ăn"],
    ["Glucosamin 500mg",  30, "viên", "2 viên/ngày sau ăn"],
    ["Vitamin D3 1000IU", 20, "viên", "1 viên/ngày"],
  ];

  for (let i = 0; i < medicines.length; i++) {
    const [name, qty, unit, usage] = medicines[i]!;
    await query(
      `INSERT INTO vietmis_prescription_medicines
         (prescription_code, sort_order, name, quantity, unit, usage)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (prescription_code, sort_order) DO NOTHING`,
      [TRACE_PRESC_CODE, i, name, qty, unit, usage],
    );
  }
}

// ── Fetch a pending event row by exact timestamp ──────────────────────────────

async function fetchDueEvent(
  workflowId:       string,
  prescriptionCode: string,
  eventType:        string,
): Promise<WorkflowEventWithPatient | null> {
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
     JOIN clients c            ON c.id  = pw.patient_id
    WHERE pwe.workflow_id       = $1
      AND pwe.prescription_code = $2
      AND pwe.event_type        = $3
      AND pwe.status            = 'pending'
      AND pwe.scheduled_at     <= NOW()`,
    [workflowId, prescriptionCode, eventType],
  );
  return res.rows[0] ?? null;
}

// ── Poll until an event is due ───────────────────────────────────────────────

async function pollUntilDue(
  workflowId:       string,
  prescriptionCode: string,
  eventType:        string,
  timeoutMs:        number,
): Promise<WorkflowEventWithPatient> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;

    const tick = async (): Promise<void> => {
      const event = await fetchDueEvent(workflowId, prescriptionCode, eventType);
      if (event) {
        console.log("  due!");
        resolve(event);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timeout: ${eventType} not due within ${timeoutMs}ms`));
        return;
      }
      process.stdout.write(".");
      setTimeout(() => { tick().catch(reject); }, POLL_INTERVAL_MS);
    };

    tick().catch(reject);
  });
}

// ── Fast-forward: back-date scheduled_at ─────────────────────────────────────

async function setEventDue(workflowId: string, prescriptionCode: string, eventType: string): Promise<void> {
  await query(
    `UPDATE patient_workflow_events
        SET scheduled_at = NOW() - INTERVAL '1 minute'
      WHERE workflow_id       = $1
        AND prescription_code = $2
        AND event_type        = $3
        AND status            = 'pending'`,
    [workflowId, prescriptionCode, eventType],
  );
}

// ── Print all events for this patient ─────────────────────────────────────────

async function printEventLog(workflowId: string): Promise<void> {
  const res = await query<{
    prescription_code: string;
    event_type:        string;
    status:            string;
    scheduled_at:      string;
    executed_at:       string | null;
  }>(
    `SELECT prescription_code, event_type, status, scheduled_at, executed_at
       FROM patient_workflow_events
      WHERE workflow_id = $1
      ORDER BY created_at`,
    [workflowId],
  );

  console.log("\n┌─ EVENT LOG ─────────────────────────────────────────────────────────────────────");
  for (const row of res.rows) {
    const sched  = new Date(row.scheduled_at).toISOString().slice(0, 19).replace("T", " ");
    const execAt = row.executed_at
      ? new Date(row.executed_at).toISOString().slice(0, 19).replace("T", " ")
      : "pending";
    const type   = row.event_type.padEnd(26);
    const status = row.status.padEnd(8);
    console.log(`│ ${row.prescription_code}  ${type}  ${status}  sched=${sched}  exec=${execAt}`);
  }
  console.log("└────────────────────────────────────────────────────────────────────────────────\n");
}

// ── Test ──────────────────────────────────────────────────────────────────────

describe("workflow-trace", () => {
  afterAll(async () => {
    await closePool();
  });

  test("full 3-stage workflow trace", async () => {
    console.log("=== Workflow Trace ===");
    console.log(`Presc: ${TRACE_PRESC_CODE}  (fresh per run)`);
    console.log(`Phone: ${MY_PHONE}`);
    console.log(`Exam:  in ${NEXT_EXAM_DAYS} days`);
    console.log(`Delivery delay: ${DELIVERY_DELAY_SEC}s real wait\n`);

    await seed();
    console.log("Seed OK");

    const workflowId = await upsertPatientWorkflow({
      patientId:   TRACE_CLIENT_ID,
      patientCode: TRACE_PATIENT_CODE,
    });
    console.log(`Workflow ID: ${workflowId}`);

    const skipped = await supersedePendingEvents(workflowId, TRACE_PRESC_CODE);
    if (skipped > 0) {
      console.log(`Superseded ${skipped} stale pending event(s) from previous runs`);
    }

    // ── Stage 1: prescription_delivery — real 20s wait ───────────────────────

    console.log(`\n─── Stage 1: prescription_delivery (fires in ${DELIVERY_DELAY_SEC}s) ───`);
    const deliveryAt = new Date(Date.now() + DELIVERY_DELAY_SEC * 1000);
    await createWorkflowEvent({
      workflowId,
      prescriptionCode: TRACE_PRESC_CODE,
      eventType:        "prescription_delivery",
      payload:          { next_exam_date_iso: NEXT_EXAM_ISO },
      scheduledAt:      deliveryAt,
    });
    console.log(`Event created, scheduled at ${deliveryAt.toISOString()}`);
    process.stdout.write(`Waiting ${DELIVERY_DELAY_SEC}s`);

    const stage1 = await pollUntilDue(
      workflowId, TRACE_PRESC_CODE, "prescription_delivery",
      (DELIVERY_DELAY_SEC + 10) * 1000,
    );
    console.log(`Firing event ${stage1.id}`);
    await handlePrescriptionDelivery(stage1, consoleSend, async () => false);

    // ── Stage 2: appointment_reminder — fast-forward ─────────────────────────

    console.log("─── Stage 2: appointment_reminder (fast-forward) ───");
    await setEventDue(workflowId, TRACE_PRESC_CODE, "appointment_reminder");

    const stage2 = await fetchDueEvent(workflowId, TRACE_PRESC_CODE, "appointment_reminder");
    expect(stage2).not.toBeNull();
    console.log(`Firing event ${stage2!.id}`);
    await handleAppointmentReminder(stage2!, consoleSend);

    // ── Stage 3: post_checkup — fast-forward ─────────────────────────────────

    console.log("─── Stage 3: post_checkup (fast-forward) ───");
    await setEventDue(workflowId, TRACE_PRESC_CODE, "post_checkup");

    const stage3 = await fetchDueEvent(workflowId, TRACE_PRESC_CODE, "post_checkup");
    expect(stage3).not.toBeNull();
    console.log(`Firing event ${stage3!.id}`);
    await handlePostCheckup(stage3!, { enabled: true, zaloSend: consoleSend });

    // ── Summary ──────────────────────────────────────────────────────────────

    await printEventLog(workflowId);
    console.log("All 3 stages complete. Events remain in clinic_test — check NocoDB.");
  }, 60_000);
});
