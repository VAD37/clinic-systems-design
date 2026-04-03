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
const TEST_PHONE        = "+84900000099";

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
    `INSERT INTO vietmis_patients (patient_code, full_name, client_id)
     VALUES ($1, 'Test Workflow Patient', $2)
     ON CONFLICT (patient_code) DO NOTHING`,
    [TEST_PATIENT_CODE, TEST_CLIENT_ID],
  );
  // vietmis_prescription (provides next_exam_date)
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, next_exam_date, created_at_unix)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (prescription_code) DO NOTHING`,
    [TEST_PRESC_CODE, TEST_PATIENT_CODE, NEXT_EXAM_UNIX, BASELINE_UNIX],
  );
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, next_exam_date, created_at_unix)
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
  const reminderRows = await query<{ id: string }>(
    "SELECT id FROM patient_workflow_events WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='appointment_reminder'",
    [workflowId, TEST_PRESC_CODE],
  );
  const reminderId = reminderRows.rows[0]!.id;
  await setEventDue(reminderId);

  const sentBefore = sent.length;
  const reminderEvents = await getPendingEvents("appointment_reminder", { byDate: new Date() });
  const reminderMine = reminderEvents.find((e) => e.prescription_code === TEST_PRESC_CODE);
  assert("appointment_reminder now due", reminderMine !== undefined);

  await handleAppointmentReminder(reminderMine!, mockZalo);
  assert("Zalo mock called again (reminder)", sent.length === sentBefore + 1);

  const reminderDone = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE id = $1", [reminderId],
  );
  assert("appointment_reminder status=done", reminderDone.rows[0]?.status === "done");

  // 1e. post_checkup should now exist
  const hasPostCheckup = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "post_checkup");
  assert("post_checkup event created", hasPostCheckup);

  // 1f. Fast-forward and fire post_checkup
  const postRows = await query<{ id: string }>(
    "SELECT id FROM patient_workflow_events WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='post_checkup'",
    [workflowId, TEST_PRESC_CODE],
  );
  const postId = postRows.rows[0]!.id;
  await setEventDue(postId);

  const sentBefore2 = sent.length;
  const postEvents = await getPendingEvents("post_checkup", { byDate: new Date() });
  const postMine = postEvents.find((e) => e.prescription_code === TEST_PRESC_CODE);
  assert("post_checkup now due", postMine !== undefined);

  await handlePostCheckup(postMine!, { enabled: true, zaloSend: mockZalo });
  assert("Zalo mock called again (post-checkup)", sent.length === sentBefore2 + 1);

  const postDone = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE id = $1", [postId],
  );
  assert("post_checkup status=done", postDone.rows[0]?.status === "done");

  console.log("  → Full cycle complete");
}

// ── Test 2: Supersession — new prescription cancels old pending events ────────

async function testSupersession(): Promise<void> {
  console.log("\n[Test 2: Supersession]");

  // Create workflow with P1 appointment_reminder pending
  const workflowId = await upsertPatientWorkflow({
    patientId:   TEST_CLIENT_ID,
    patientCode: TEST_PATIENT_CODE,
  });

  // Simulate P1 cycle partially done: delivery done, reminder pending
  await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,
    eventType:        "prescription_delivery",
    payload:          { next_exam_date_unix: NEXT_EXAM_UNIX },
    scheduledAt:      new Date(),
  });
  // Mark delivery done manually
  await query(
    "UPDATE patient_workflow_events SET status='done', executed_at=NOW() WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='prescription_delivery'",
    [workflowId, TEST_PRESC_CODE],
  );
  await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,
    eventType:        "appointment_reminder",
    payload:          { next_exam_date_unix: NEXT_EXAM_UNIX },
    scheduledAt:      new Date(Date.now() + 86400 * 1000),
  });

  const p1ReminderHasBefore = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "appointment_reminder");
  assert("P1 appointment_reminder exists before supersession", p1ReminderHasBefore);

  // Now supersede with P2
  const skipped = await supersedePendingEvents(workflowId, TEST_PRESC_CODE2);
  assert("supersedePendingEvents skipped > 0", skipped > 0, `skipped=${skipped}`);

  const p1ReminderStatus = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='appointment_reminder'",
    [workflowId, TEST_PRESC_CODE],
  );
  assert("P1 appointment_reminder now skipped", p1ReminderStatus.rows[0]?.status === "skipped");

  console.log("  → Supersession correct");
}

// ── Test 3: Disabled post-exam — events marked skipped ───────────────────────

async function testDisabledPostExam(): Promise<void> {
  console.log("\n[Test 3: Disabled post-exam]");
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
  const mine = events.find((e) => e.prescription_code === TEST_PRESC_CODE);
  assert("post_checkup pending", mine !== undefined);

  await handlePostCheckup(mine!, { enabled: false, zaloSend: mockZalo });

  assert("Zalo NOT called when disabled", sent.length === 0);

  const status = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE id = $1", [mine!.id],
  );
  assert("post_checkup status=skipped", status.rows[0]?.status === "skipped");

  console.log("  → Disabled post-exam correct");
}

// ── Test 4: null next_exam_date — cycle stops after delivery ─────────────────

async function testNullExamDate(): Promise<void> {
  console.log("\n[Test 4: Null next_exam_date]");
  const sent: Array<{ to: string | null; text: string }> = [];
  const mockZalo = createMockZaloSend(sent);

  // Update prescription to have null exam date
  await query(
    "UPDATE vietmis_prescriptions SET next_exam_date = NULL WHERE prescription_code = $1",
    [TEST_PRESC_CODE],
  );

  const workflowId = await upsertPatientWorkflow({
    patientId:   TEST_CLIENT_ID,
    patientCode: TEST_PATIENT_CODE,
  });

  await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,
    eventType:        "prescription_delivery",
    payload:          { next_exam_date_unix: null },
    scheduledAt:      new Date(),
  });

  const events = await getPendingEvents("prescription_delivery", { byDate: new Date() });
  const mine = events.find((e) => e.prescription_code === TEST_PRESC_CODE);
  assert("prescription_delivery pending", mine !== undefined);

  await handlePrescriptionDelivery(mine!, mockZalo);

  assert("Zalo called (delivery still sent)", sent.length === 1);

  const deliveryStatus = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE id = $1", [mine!.id],
  );
  assert("prescription_delivery status=done", deliveryStatus.rows[0]?.status === "done");

  const hasReminder = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "appointment_reminder");
  assert("appointment_reminder NOT created (no exam date)", !hasReminder);

  // Restore exam date for other tests
  await query(
    "UPDATE vietmis_prescriptions SET next_exam_date = $1 WHERE prescription_code = $2",
    [NEXT_EXAM_UNIX, TEST_PRESC_CODE],
  );

  console.log("  → Null exam date handled correctly");
}

// ── Test 5: Manual trigger for specific prescription ─────────────────────────

async function testManualTrigger(): Promise<void> {
  console.log("\n[Test 5: Manual trigger via runWorkflowForPrescription]");
  const sent: Array<{ to: string | null; text: string }> = [];
  const mockZalo = createMockZaloSend(sent);

  const result = await runWorkflowForPrescription(TEST_PRESC_CODE, {
    zaloSend: mockZalo,
    postCheckupEnabled: true,
  });
  assert("runWorkflowForPrescription returns ok", result.ok, result.error);
  assert("Zalo called for delivery (manual trigger)", sent.length >= 1);

  const deliveryExists = await query<{ status: string }>(
    `SELECT status FROM patient_workflow_events
      WHERE prescription_code = $1 AND event_type = 'prescription_delivery'
      ORDER BY created_at DESC LIMIT 1`,
    [TEST_PRESC_CODE],
  );
  assert("prescription_delivery event exists after manual trigger", deliveryExists.rows.length > 0);

  console.log("  → Manual trigger correct");
}

// ── Test 6: skipOrphanedPendingEvents ─────────────────────────────────────────

async function testOrphanSupersession(): Promise<void> {
  console.log("\n[Test 6: skipOrphanedPendingEvents safety net]");

  const workflowId = await upsertPatientWorkflow({
    patientId:   TEST_CLIENT_ID,
    patientCode: TEST_PATIENT_CODE,
  });

  // Create pending reminder for OLD prescription (P1) while P2 is the latest
  await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,  // older prescription
    eventType:        "appointment_reminder",
    payload:          { next_exam_date_unix: NEXT_EXAM_UNIX },
    scheduledAt:      new Date(Date.now() + 86400 * 1000),
  });

  // P2 has larger created_at_unix so it is "latest" — skipOrphanedPendingEvents should skip P1's reminder
  const skipped = await skipOrphanedPendingEvents();
  assert("orphaned events skipped > 0", skipped > 0, `skipped=${skipped}`);

  const status = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='appointment_reminder'",
    [workflowId, TEST_PRESC_CODE],
  );
  assert("P1 appointment_reminder now skipped by orphan scan", status.rows[0]?.status === "skipped");

  console.log("  → Orphan supersession correct");
}

// ── Main runner ───────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("=== Workflow Cycle Integration Tests ===");
  console.log(`DB: ${dbName}`);

  try {
    await seed();

    await testFullCycle();
    await cleanup();
    await seed();

    await testSupersession();
    await cleanup();
    await seed();

    await testDisabledPostExam();
    await cleanup();
    await seed();

    await testNullExamDate();
    await cleanup();
    await seed();

    await testManualTrigger();
    await cleanup();
    await seed();

    await testOrphanSupersession();
  } finally {
    await cleanup();
    await closePool();
  }

  console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Test runner crashed:", err);
  process.exit(1);
});
