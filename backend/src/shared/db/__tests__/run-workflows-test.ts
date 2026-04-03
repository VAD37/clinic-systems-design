/**
 * Integration tests for shared/db/workflows.ts
 *
 * Requires: clinic_test DB (npm run db:init:test)
 * Run: npm run test:workflows:db
 *
 * Seeds a BN99/client row, runs all workflow helpers, verifies state, cleans up.
 * Safety guard: exits if DB_NAME !== 'clinic_test'.
 */

import { query, closePool } from "../../../db/client";
import {
  upsertPatientWorkflow,
  getWorkflowByPatientCode,
  createWorkflowEvent,
  hasWorkflowEvent,
  supersedePendingEvents,
  getPendingEvents,
  markEventRunning,
  markEventDone,
  markEventFailed,
  markEventSkipped,
} from "../workflows";

// ── Safety guard ──────────────────────────────────────────────────────────────

const dbName = process.env["DB_NAME"] ?? "clinic";
if (dbName !== "clinic_test") {
  console.error(`ABORT: DB_NAME=${dbName}. Run with cross-env DB_NAME=clinic_test`);
  process.exit(1);
}

// ── Test infrastructure ────────────────────────────────────────────────────────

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

// ── Seed data ─────────────────────────────────────────────────────────────────

const TEST_CLIENT_ID  = "01960000-0000-7000-0000-000099000001";
const TEST_PATIENT_CODE = "BN990101099";
const TEST_PHONE      = "+84900000099";
const TEST_PRESC_CODE = "DT990101001";
const TEST_PRESC_OLD  = "DT990101000";

async function seed(): Promise<void> {
  await query(
    `INSERT INTO clients
       (id, patient_code, full_name, phone_normalized, tags, created_at, updated_at)
     VALUES ($1, $2, 'Test Workflow Patient', $3, '{}', NOW(), NOW())
     ON CONFLICT (id) DO NOTHING`,
    [TEST_CLIENT_ID, TEST_PATIENT_CODE, TEST_PHONE],
  );
}

async function cleanup(): Promise<void> {
  // Delete events first (FK constraint)
  await query(
    `DELETE FROM patient_workflow_events
       WHERE workflow_id IN (
         SELECT id FROM patient_workflows WHERE patient_id = $1
       )`,
    [TEST_CLIENT_ID],
  );
  await query("DELETE FROM patient_workflows WHERE patient_id = $1", [TEST_CLIENT_ID]);
  await query("DELETE FROM clients WHERE id = $1", [TEST_CLIENT_ID]);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function testUpsertPatientWorkflow(): Promise<string> {
  console.log("\n[upsertPatientWorkflow]");

  const id = await upsertPatientWorkflow({
    patientId:   TEST_CLIENT_ID,
    patientCode: TEST_PATIENT_CODE,
  });

  assert("returns a UUID string", typeof id === "string" && id.length > 0, id);

  // Calling again must return the same id (upsert)
  const id2 = await upsertPatientWorkflow({
    patientId:   TEST_CLIENT_ID,
    patientCode: TEST_PATIENT_CODE,
  });
  assert("upsert returns same id", id === id2, `got ${id2}`);

  return id;
}

async function testGetWorkflowByPatientCode(): Promise<void> {
  console.log("\n[getWorkflowByPatientCode]");

  const row = await getWorkflowByPatientCode(TEST_PATIENT_CODE);
  assert("found by patient_code",   row !== null);
  assert("patient_id matches",      row?.patient_id === TEST_CLIENT_ID);
  assert("patient_code matches",    row?.patient_code === TEST_PATIENT_CODE);
}

async function testCreateWorkflowEvent(workflowId: string): Promise<string> {
  console.log("\n[createWorkflowEvent]");

  const id = await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,
    eventType:        "prescription_delivery",
    payload:          { next_exam_date_unix: 1800000000 },
    scheduledAt:      new Date(Date.now() + 60_000),
  });

  assert("returns a UUID string", typeof id === "string" && id.length > 0, id);

  const res = await query<{ event_type: string; status: string; payload: Record<string, unknown> }>(
    "SELECT event_type, status, payload FROM patient_workflow_events WHERE id = $1",
    [id],
  );
  const row = res.rows[0];
  assert("event_type stored",          row?.event_type === "prescription_delivery");
  assert("status = pending",           row?.status     === "pending");
  assert("payload.next_exam_date_unix", row?.payload?.["next_exam_date_unix"] === 1800000000);

  // Second insert for same (workflow_id, prescription_code, event_type) must return same id
  const id2 = await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,
    eventType:        "prescription_delivery",
    payload:          { next_exam_date_unix: null },
  });
  assert("ON CONFLICT returns same id", id === id2, `got ${id2}`);

  return id;
}

async function testHasWorkflowEvent(workflowId: string): Promise<void> {
  console.log("\n[hasWorkflowEvent]");

  const yes = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "prescription_delivery");
  assert("returns true when exists",  yes === true);

  const no = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "post_checkup");
  assert("returns false when absent", no === false);
}

async function testSupersedePendingEvents(workflowId: string): Promise<void> {
  console.log("\n[supersedePendingEvents]");

  // Create an old event for an older prescription
  await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_OLD,
    eventType:        "appointment_reminder",
    payload:          {},
  });

  const count = await supersedePendingEvents(workflowId, TEST_PRESC_CODE);
  assert("skipped old event",  count >= 1, `count=${count}`);

  const res = await query<{ status: string }>(
    `SELECT status FROM patient_workflow_events
      WHERE workflow_id = $1 AND prescription_code = $2 AND event_type = 'appointment_reminder'`,
    [workflowId, TEST_PRESC_OLD],
  );
  assert("old event is now skipped", res.rows[0]?.status === "skipped");
}

async function testGetPendingEvents(workflowId: string): Promise<string> {
  console.log("\n[getPendingEvents]");

  // prescription_delivery event exists and is pending (created earlier)
  const rows = await getPendingEvents("prescription_delivery", { ignoreSchedule: true });
  const found = rows.find((r) => r.workflow_id === workflowId);
  assert("returns pending event",           found !== undefined, `got ${rows.length} rows`);
  assert("patient_id populated",            found?.patient_id === TEST_CLIENT_ID);
  assert("client_phone_normalized populated", found?.client_phone_normalized === TEST_PHONE);
  assert("client_full_name populated",      typeof found?.client_full_name === "string");

  return found!.id;
}

async function testStatusTransitions(eventId: string): Promise<void> {
  console.log("\n[markEventRunning / markEventDone]");

  await markEventRunning(eventId);
  const r1 = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE id = $1", [eventId],
  );
  assert("status = running", r1.rows[0]?.status === "running");

  await markEventDone(eventId);
  const r2 = await query<{ status: string; executed_at: unknown }>(
    "SELECT status, executed_at FROM patient_workflow_events WHERE id = $1", [eventId],
  );
  assert("status = done",         r2.rows[0]?.status === "done");
  assert("executed_at set",       r2.rows[0]?.executed_at !== null);
}

async function testMarkEventFailed(workflowId: string): Promise<void> {
  console.log("\n[markEventFailed]");

  const id = await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,
    eventType:        "appointment_reminder",
    payload:          { next_exam_date_unix: null },
  });

  await markEventFailed(id, "Zalo delivery failed: user not found");

  const res = await query<{ status: string; payload: Record<string, unknown> }>(
    "SELECT status, payload FROM patient_workflow_events WHERE id = $1", [id],
  );
  const row = res.rows[0];
  assert("status = failed",           row?.status === "failed");
  assert("payload.error set",         (row?.payload?.["error"] as string)?.includes("Zalo delivery failed"));
}

async function testMarkEventSkipped(workflowId: string): Promise<void> {
  console.log("\n[markEventSkipped]");

  const id = await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,
    eventType:        "post_checkup",
    payload:          {},
  });

  await markEventSkipped(id);

  const res = await query<{ status: string }>(
    "SELECT status FROM patient_workflow_events WHERE id = $1", [id],
  );
  assert("status = skipped", res.rows[0]?.status === "skipped");
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`=== shared/db/workflows.ts integration tests (DB: ${dbName}) ===`);

  await cleanup();  // start clean
  await seed();

  try {
    const workflowId = await testUpsertPatientWorkflow();
    await testGetWorkflowByPatientCode();
    const eventId = await testCreateWorkflowEvent(workflowId);
    await testHasWorkflowEvent(workflowId);
    await testSupersedePendingEvents(workflowId);
    await testGetPendingEvents(workflowId);
    await testStatusTransitions(eventId);
    await testMarkEventFailed(workflowId);
    await testMarkEventSkipped(workflowId);
  } finally {
    await cleanup();
    await closePool();
  }

  console.log(`\n${"─".repeat(40)}`);
  console.log(`Results: ${passed} passed, ${failed} failed`);

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Test runner error:", err);
  process.exit(1);
});
