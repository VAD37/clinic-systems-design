/**
 * run-workflow-trace-test.ts — Live trace of the full 3-stage workflow cycle.
 *
 * Purpose:
 *   Seeds a test prescription in clinic_test, runs all 3 workflow stages, and
 *   prints full Zalo message text to console. Does NOT clean up — events remain
 *   in clinic_test so you can inspect them in NocoDB.
 *
 * Stage timing:
 *   prescription_delivery  — real 20-second wait (polls until scheduled_at <= NOW())
 *   appointment_reminder   — fast-forwarded (simulates 1-hour cron reaching due date)
 *   post_checkup           — fast-forwarded (simulates 1-hour cron reaching due date)
 *
 * Each run generates a fresh prescription code (DT9904XXXXXX) so events
 * accumulate across runs. Pending events from a previous incomplete run are
 * superseded (marked skipped) automatically.
 *
 * Run: npm run test:workflow:trace
 *
 * Requires: clinic_test DB (npm run db:init:test + npm run migrate:workflow:test)
 * Safety guard: exits if DB_NAME !== 'clinic_test'.
 */

// ── Configuration ─────────────────────────────────────────────────────────────

const MY_PHONE              = "+84900000000";
const NEXT_EXAM_DAYS        = 30;   // days from now for the fake appointment
const DELIVERY_DELAY_SEC    = 20;   // real wait before prescription_delivery fires
const POLL_INTERVAL_MS      = 2000; // how often to check if the event is due

// ─────────────────────────────────────────────────────────────────────────────

import { query, closePool }                  from "../../../db/client";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  supersedePendingEvents,
}                                            from "../../../shared/db/workflows";
import { handlePrescriptionDelivery }        from "../handle-prescription-delivery";
import { handleAppointmentReminder }         from "../handle-appointment-reminder";
import { handlePostCheckup }                 from "../handle-post-checkup";
import type { WorkflowEventWithPatient }     from "../../../shared/db/workflows";
import type { ZaloSendFn }                  from "../zalo-delivery";
import { requireTestDatabase }              from "../../../shared/test-guard";

// ── Safety guard ──────────────────────────────────────────────────────────────

const dbName = requireTestDatabase("npm run test:workflow:trace");

// ── Trace patient — fixed across runs ─────────────────────────────────────────

const TRACE_CLIENT_ID    = "01960000-0000-7000-0000-000099000042";
const TRACE_PATIENT_CODE = "BN990401042";

// Fresh prescription code each run — triggers supersession of any pending events
const RUN_SUFFIX       = Date.now().toString().slice(-6);
const TRACE_PRESC_CODE = `DT9904${RUN_SUFFIX}`;

const NOW_UNIX       = Math.floor(Date.now() / 1000);
const NEXT_EXAM_UNIX = NOW_UNIX + NEXT_EXAM_DAYS * 86400;

// ── Console Zalo sender — prints full message, returns fake msg ID ─────────────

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
       (prescription_code, patient_code, next_exam_date, created_at_unix)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (prescription_code) DO NOTHING`,
    [TRACE_PRESC_CODE, TRACE_PATIENT_CODE, NEXT_EXAM_UNIX, NOW_UNIX],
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

// ── Fetch a pending event row by timestamp (not date-only) ───────────────────
//
// getPendingEvents() uses scheduled_at::date comparison, which would make a
// 20-second delay invisible. We use a direct timestamp query here so the poll
// loop respects the actual scheduled_at time.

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

// ── Poll until an event is due, then return it ───────────────────────────────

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

// ── Fast-forward: back-date an event's scheduled_at so it's due now ──────────
// Used for appointment_reminder and post_checkup which would normally be days
// away. In production these are checked on a 1-hour cron interval.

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

// ── Print all events for this patient to console ──────────────────────────────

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

  console.log("\n┌─ EVENT LOG (clinic_test — check in NocoDB) ────────────────────────────────────────");
  for (const row of res.rows) {
    const sched  = new Date(row.scheduled_at).toISOString().slice(0, 19).replace("T", " ");
    const execAt = row.executed_at
      ? new Date(row.executed_at).toISOString().slice(0, 19).replace("T", " ")
      : "pending";
    const type   = row.event_type.padEnd(26);
    const status = row.status.padEnd(8);
    console.log(`│ ${row.prescription_code}  ${type}  ${status}  sched=${sched}  exec=${execAt}`);
  }
  console.log("└────────────────────────────────────────────────────────────────────────────────────\n");
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("=== Workflow Trace (clinic_test) ===");
  console.log(`DB:    ${dbName}`);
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

  // ── Stage 1: prescription_delivery — real 20s wait ─────────────────────────

  console.log(`\n─── Stage 1: prescription_delivery (fires in ${DELIVERY_DELAY_SEC}s) ───────────────────`);
  const deliveryAt = new Date(Date.now() + DELIVERY_DELAY_SEC * 1000);
  await createWorkflowEvent({
    workflowId,
    prescriptionCode: TRACE_PRESC_CODE,
    eventType:        "prescription_delivery",
    payload:          { next_exam_date_unix: NEXT_EXAM_UNIX },
    scheduledAt:      deliveryAt,
  });
  console.log(`Event created, scheduled at ${deliveryAt.toISOString()}`);
  process.stdout.write(`Waiting ${DELIVERY_DELAY_SEC}s`);

  const stage1 = await pollUntilDue(
    workflowId, TRACE_PRESC_CODE, "prescription_delivery",
    (DELIVERY_DELAY_SEC + 10) * 1000,
  );
  console.log(`Firing event ${stage1.id}`);
  await handlePrescriptionDelivery(stage1, consoleSend);

  // ── Stage 2: appointment_reminder — fast-forward (simulates 1h cron) ───────

  console.log("─── Stage 2: appointment_reminder (fast-forward) ─────────────────────────────────");
  await setEventDue(workflowId, TRACE_PRESC_CODE, "appointment_reminder");

  const stage2 = await fetchDueEvent(workflowId, TRACE_PRESC_CODE, "appointment_reminder");
  if (!stage2) {
    console.error("ERROR: appointment_reminder event not found after fast-forward");
    process.exit(1);
  }
  console.log(`Firing event ${stage2.id}`);
  await handleAppointmentReminder(stage2, consoleSend);

  // ── Stage 3: post_checkup — fast-forward (simulates 1h cron) ───────────────

  console.log("─── Stage 3: post_checkup (fast-forward) ─────────────────────────────────────────");
  await setEventDue(workflowId, TRACE_PRESC_CODE, "post_checkup");

  const stage3 = await fetchDueEvent(workflowId, TRACE_PRESC_CODE, "post_checkup");
  if (!stage3) {
    console.error("ERROR: post_checkup event not found after fast-forward");
    process.exit(1);
  }
  console.log(`Firing event ${stage3.id}`);
  await handlePostCheckup(stage3, { enabled: true, zaloSend: consoleSend });

  // ── Summary ────────────────────────────────────────────────────────────────

  await printEventLog(workflowId);
  console.log("All 3 stages complete. Events remain in clinic_test — check NocoDB.");
  await closePool();
}

main().catch((err) => {
  console.error("Trace runner crashed:", err);
  process.exit(1);
});
