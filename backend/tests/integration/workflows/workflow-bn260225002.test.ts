/**
 * Integration test — full 3-stage workflow for real patient BN260225002.
 *
 * Each run mints a unique prescription code via an atomic DB counter
 * (clinic_config key: test_run_bn260225002_seq → DT99020001, DT99020002, ...).
 * Old prescriptions and their events are NEVER deleted — they accumulate in clinic_test
 * for debugging via NocoDB. supersedePendingEvents() is called for the current run's
 * code only, to handle crash recovery from aborted prior runs.
 *
 * Zalo delivery is console-only. Replace consoleSend with defaultZaloSend when
 * Zalo OA integration is ready (see services/workflows/zalo-delivery.ts TODO).
 *
 * Run: npx vitest run --project=integration tests/integration/workflows/workflow-bn260225002.test.ts
 */

import { describe, test, expect, afterAll } from "vitest";
import { query, closePool } from "../../setup/helpers";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  hasWorkflowEvent,
  supersedePendingEvents,
} from "../../../src/shared/db/workflows";
import { handlePrescriptionDelivery } from "../../../src/services/workflows/handle-prescription-delivery";
import { handleAppointmentReminder }  from "../../../src/services/workflows/handle-appointment-reminder";
import { handlePostCheckup }          from "../../../src/services/workflows/handle-post-checkup";
import type { WorkflowEventWithPatient } from "../../../src/shared/db/workflows";
import type { ZaloSendFn }               from "../../../src/services/workflows/zalo-delivery";
import {
  PATIENT_CODE,
  PHONE_NORMALIZED,
  CLIENT_FULL_NAME,
  PRESC_CODE_PREFIX,
  COUNTER_KEY,
  TEST_EXAM_MEDICINES,
} from "../../unit/patient/bn260225002.expected";

// ── Configuration ─────────────────────────────────────────────────────────────

const DELIVERY_DELAY_SEC = 10;
const POLL_INTERVAL_MS   = 1000;

// ── Prescription code — atomic DB counter ─────────────────────────────────────

/**
 * Atomically increment the per-test counter in clinic_config and return a
 * globally unique prescription code for this run.
 * DT9902 prefix is safe: real clinic codes follow DT{DDMMYY}{seq} e.g. DT260225004.
 */
async function nextTestPrescCode(): Promise<string> {
  const res = await query<{ value: string }>(
    `INSERT INTO clinic_config (key, value)
     VALUES ($1, '1')
     ON CONFLICT (key) DO UPDATE
       SET value = (clinic_config.value::int + 1)::text,
           updated_at = NOW()
     RETURNING value`,
    [COUNTER_KEY],
  );
  const seq = Number(res.rows[0]!.value);
  return `${PRESC_CODE_PREFIX}${seq.toString().padStart(4, "0")}`;
}

// ── Client lookup / creation ──────────────────────────────────────────────────

interface ClientInfo {
  clientId:   string;
  clientName: string | null;
}

/**
 * Look up BN260225002 in clients. If the row doesn't exist yet (clinic_test
 * starting fresh), insert a minimal record so the workflow FK chain works.
 */
async function findOrCreateClient(): Promise<ClientInfo> {
  const existing = await query<{ id: string; full_name: string | null }>(
    "SELECT id, full_name FROM clients WHERE patient_code = $1",
    [PATIENT_CODE],
  );
  if (existing.rows.length > 0) {
    const row = existing.rows[0]!;
    return { clientId: row.id, clientName: row.full_name };
  }

  // Not yet in this DB — create a minimal record
  const { v7: uuidv7 } = await import("uuid");
  const clientId = uuidv7();
  await query(
    `INSERT INTO clients (id, patient_code, phone_normalized, full_name, tags, created_at, updated_at)
     VALUES ($1, $2, $3, $4, '{}', NOW(), NOW())
     ON CONFLICT (patient_code) DO NOTHING`,
    [clientId, PATIENT_CODE, PHONE_NORMALIZED, CLIENT_FULL_NAME],
  );
  // Re-fetch (row now guaranteed to exist)
  const refetch = await query<{ id: string; full_name: string | null }>(
    "SELECT id, full_name FROM clients WHERE patient_code = $1",
    [PATIENT_CODE],
  );
  const row = refetch.rows[0]!;
  return { clientId: row.id, clientName: row.full_name };
}

// ── Seed prescription for this run ───────────────────────────────────────────

async function seedPrescription(prescCode: string, clientId: string): Promise<void> {
  const nextExamDate = new Date(Date.now() + 30 * 86400_000);

  // Ensure vietmis_patients row exists for this client (FK chain)
  await query(
    `INSERT INTO vietmis_patients (patient_code, full_name, client_id)
     VALUES ($1, 'BN260225002 Test Patient', $2)
     ON CONFLICT (patient_code) DO NOTHING`,
    [PATIENT_CODE, clientId],
  );

  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, next_exam_date_at, created_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (prescription_code) DO NOTHING`,
    [prescCode, PATIENT_CODE, nextExamDate],
  );

  for (let i = 0; i < TEST_EXAM_MEDICINES.length; i++) {
    const m = TEST_EXAM_MEDICINES[i]!;
    await query(
      `INSERT INTO vietmis_prescription_medicines
         (prescription_code, sort_order, name, quantity, unit, usage)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (prescription_code, sort_order) DO NOTHING`,
      [prescCode, i, m.name, m.quantity, m.unit, m.usage],
    );
  }
}

// ── Console Zalo sender ───────────────────────────────────────────────────────
// TODO: replace with defaultZaloSend from zalo-delivery.ts once Zalo OA integration is ready

const consoleSend: ZaloSendFn = async (zaloContactId, phone, text) => {
  const to = zaloContactId ?? phone ?? "NO_CONTACT";
  console.log("");
  console.log("┌─ ZALO MESSAGE ────────────────────────────────────────────");
  console.log(`│ To: ${to}`);
  console.log("│");
  for (const line of text.split("\n")) {
    console.log(`│ ${line}`);
  }
  console.log("└───────────────────────────────────────────────────────────");
  console.log("");
  return `trace-msg-${Date.now()}`;
};

// ── DB helpers ────────────────────────────────────────────────────────────────

/** Back-date a pending event so it fires immediately on next poll. */
async function setEventDue(
  workflowId:       string,
  prescriptionCode: string,
  eventType:        string,
): Promise<void> {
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

/** Fetch a single due pending event (status=pending AND scheduled_at <= NOW()). */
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
       c.full_name         AS client_full_name,
       c.phone_normalized  AS client_phone_normalized,
       c.zalo_contact_id   AS client_zalo_contact_id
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

/**
 * Poll DB until prescription_delivery event is due (scheduled_at <= NOW()).
 * Prints dots to stdout so the wait is visible in CI output.
 */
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
        process.stdout.write(" due!\n");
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

/** Print all workflow events for this patient in a readable table. */
async function printEventLog(workflowId: string): Promise<void> {
  const res = await query<{
    prescription_code: string;
    event_type:        string;
    status:            string;
    scheduled_at:      Date;
    executed_at:       Date | null;
  }>(
    `SELECT prescription_code, event_type, status, scheduled_at, executed_at
       FROM patient_workflow_events
      WHERE workflow_id = $1
      ORDER BY created_at DESC
      LIMIT 20`,
    [workflowId],
  );

  console.log("\n┌─ EVENT LOG (last 20) ──────────────────────────────────────────────────────────");
  for (const row of res.rows) {
    const sched  = row.scheduled_at.toISOString().slice(0, 19).replace("T", " ");
    const execAt = row.executed_at
      ? row.executed_at.toISOString().slice(0, 19).replace("T", " ")
      : "pending";
    const type   = row.event_type.padEnd(26);
    const status = row.status.padEnd(8);
    console.log(`│ ${row.prescription_code}  ${type}  ${status}  sched=${sched}  exec=${execAt}`);
  }
  console.log("└────────────────────────────────────────────────────────────────────────────────\n");
}

// ── Test state (set during test, used in afterAll) ────────────────────────────

let workflowIdForCleanup: string | null = null;
let prescCodeForCleanup:  string | null = null;

// ── Test ──────────────────────────────────────────────────────────────────────

describe("workflow-bn260225002", () => {
  afterAll(async () => {
    // Supersede any leftover pending events from this run (skip, don't delete)
    if (workflowIdForCleanup && prescCodeForCleanup) {
      await supersedePendingEvents(workflowIdForCleanup, prescCodeForCleanup);
    }
    await closePool();
  });

  test("BN260225002 full 3-stage workflow", async () => {
    // ── Setup ────────────────────────────────────────────────────────────────

    const prescCode = await nextTestPrescCode();
    console.log(`\n=== Workflow test for ${PATIENT_CODE} ===`);
    console.log(`Prescription: ${prescCode}`);
    console.log(`Phone: ${PHONE_NORMALIZED}`);
    console.log(`Delivery delay: ${DELIVERY_DELAY_SEC}s real wait\n`);

    const { clientId, clientName } = await findOrCreateClient();
    console.log(`Client: ${clientId} (${clientName ?? "no name"})`);

    await seedPrescription(prescCode, clientId);
    console.log("Prescription + medicines seeded OK");

    const workflowId = await upsertPatientWorkflow({
      patientId:   clientId,
      patientCode: PATIENT_CODE,
    });
    console.log(`Workflow: ${workflowId}`);

    // Crash recovery: supersede any pending events from a prior aborted run with same code
    const superseded = await supersedePendingEvents(workflowId, prescCode);
    if (superseded > 0) {
      console.log(`Superseded ${superseded} stale event(s) from prior run of ${prescCode}`);
    }

    // Store for afterAll
    workflowIdForCleanup = workflowId;
    prescCodeForCleanup  = prescCode;

    // ── Stage 1: prescription_delivery (real wait) ────────────────────────────

    const nextExamIso = new Date(Date.now() + 30 * 86400_000).toISOString();
    const deliveryAt  = new Date(Date.now() + DELIVERY_DELAY_SEC * 1000);

    console.log(`\n--- Stage 1: prescription_delivery (fires in ${DELIVERY_DELAY_SEC}s) ---`);
    await createWorkflowEvent({
      workflowId,
      prescriptionCode: prescCode,
      eventType:        "prescription_delivery",
      payload:          { next_exam_date_iso: nextExamIso },
      scheduledAt:      deliveryAt,
    });
    console.log(`Event created, scheduled at ${deliveryAt.toISOString()}`);
    process.stdout.write(`Waiting ${DELIVERY_DELAY_SEC}s`);

    const stage1 = await pollUntilDue(
      workflowId, prescCode, "prescription_delivery",
      (DELIVERY_DELAY_SEC + 25) * 1000,
    );
    console.log(`Firing event ${stage1.id}`);
    await handlePrescriptionDelivery(stage1, consoleSend, async () => false);

    // Assert stage 1 done
    const delivery = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE id = $1",
      [stage1.id],
    );
    expect(delivery.rows[0]?.status).toBe("done");
    expect(await hasWorkflowEvent(workflowId, prescCode, "appointment_reminder")).toBe(true);

    // ── Stage 2: appointment_reminder (fast-forward) ──────────────────────────

    console.log("--- Stage 2: appointment_reminder (fast-forward) ---");
    await setEventDue(workflowId, prescCode, "appointment_reminder");

    const stage2 = await fetchDueEvent(workflowId, prescCode, "appointment_reminder");
    expect(stage2).not.toBeNull();
    console.log(`Firing event ${stage2!.id}`);
    await handleAppointmentReminder(stage2!, consoleSend);

    const reminder = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE id = $1",
      [stage2!.id],
    );
    expect(reminder.rows[0]?.status).toBe("done");
    expect(await hasWorkflowEvent(workflowId, prescCode, "post_checkup")).toBe(true);

    // ── Stage 3: post_checkup (fast-forward) ──────────────────────────────────

    console.log("--- Stage 3: post_checkup (fast-forward) ---");
    await setEventDue(workflowId, prescCode, "post_checkup");

    const stage3 = await fetchDueEvent(workflowId, prescCode, "post_checkup");
    expect(stage3).not.toBeNull();
    console.log(`Firing event ${stage3!.id}`);
    await handlePostCheckup(stage3!, { enabled: true, zaloSend: consoleSend });

    const postCheckup = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE id = $1",
      [stage3!.id],
    );
    expect(postCheckup.rows[0]?.status).toBe("done");

    // ── Summary ───────────────────────────────────────────────────────────────

    await printEventLog(workflowId);
    console.log(`All 3 stages complete for ${prescCode}. Rows remain in clinic_test — check NocoDB.`);
  }, 90_000);
});
