/**
 * Integration tests for shared/db/workflows.ts
 *
 * Migrated from: src/shared/db/__tests__/run-workflows-test.ts
 * Run: npx vitest run tests/integration/db/workflows-db.test.ts
 */

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { query, closePool } from "../../setup/helpers";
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
} from "../../../src/shared/db/workflows";

// ── Seed data ─────────────────────────────────────────────────────────────────

const TEST_CLIENT_ID    = "01960000-0000-7000-0000-000099000001";
const TEST_PATIENT_CODE = "BN990101099";
const TEST_PHONE        = "+84900000000";
const TEST_PRESC_CODE   = "DT990101001";
const TEST_PRESC_OLD    = "DT990101000";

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

describe("workflows-db", () => {
  let workflowId: string;
  let deliveryEventId: string;

  beforeAll(async () => {
    await cleanup();
    await seed();
  });

  afterAll(async () => {
    await cleanup();
    await closePool();
  });

  // Tests are sequential — each builds on previous state

  test("upsertPatientWorkflow — returns UUID", async () => {
    workflowId = await upsertPatientWorkflow({
      patientId:   TEST_CLIENT_ID,
      patientCode: TEST_PATIENT_CODE,
    });
    expect(typeof workflowId).toBe("string");
    expect(workflowId.length).toBeGreaterThan(0);
  });

  test("upsertPatientWorkflow — idempotent", async () => {
    const id2 = await upsertPatientWorkflow({
      patientId:   TEST_CLIENT_ID,
      patientCode: TEST_PATIENT_CODE,
    });
    expect(id2).toBe(workflowId);
  });

  test("getWorkflowByPatientCode — found", async () => {
    const row = await getWorkflowByPatientCode(TEST_PATIENT_CODE);
    expect(row).not.toBeNull();
    expect(row?.patient_id).toBe(TEST_CLIENT_ID);
    expect(row?.patient_code).toBe(TEST_PATIENT_CODE);
  });

  test("createWorkflowEvent — returns UUID, stores event_type/status/payload", async () => {
    deliveryEventId = await createWorkflowEvent({
      workflowId,
      prescriptionCode: TEST_PRESC_CODE,
      eventType:        "prescription_delivery",
      payload:          { next_exam_date_iso: "2027-01-15T07:06:40Z" },
      scheduledAt:      new Date(Date.now() + 60_000),
    });
    expect(typeof deliveryEventId).toBe("string");
    expect(deliveryEventId.length).toBeGreaterThan(0);

    const res = await query<{ event_type: string; status: string; payload: Record<string, unknown> }>(
      "SELECT event_type, status, payload FROM patient_workflow_events WHERE id = $1",
      [deliveryEventId],
    );
    const row = res.rows[0];
    expect(row?.event_type).toBe("prescription_delivery");
    expect(row?.status).toBe("pending");
    expect(row?.payload?.["next_exam_date_iso"]).toBe("2027-01-15T07:06:40Z");
  });

  test("createWorkflowEvent — ON CONFLICT returns same id", async () => {
    const id2 = await createWorkflowEvent({
      workflowId,
      prescriptionCode: TEST_PRESC_CODE,
      eventType:        "prescription_delivery",
      payload:          { next_exam_date_iso: null },
    });
    expect(id2).toBe(deliveryEventId);
  });

  test("hasWorkflowEvent — true when exists", async () => {
    const yes = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "prescription_delivery");
    expect(yes).toBe(true);
  });

  test("hasWorkflowEvent — false when absent", async () => {
    const no = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "post_checkup");
    expect(no).toBe(false);
  });

  test("supersedePendingEvents — old event skipped", async () => {
    await createWorkflowEvent({
      workflowId,
      prescriptionCode: TEST_PRESC_OLD,
      eventType:        "appointment_reminder",
      payload:          {},
    });

    const count = await supersedePendingEvents(workflowId, TEST_PRESC_CODE);
    expect(count).toBeGreaterThanOrEqual(1);

    const res = await query<{ status: string }>(
      `SELECT status FROM patient_workflow_events
        WHERE workflow_id = $1 AND prescription_code = $2 AND event_type = 'appointment_reminder'`,
      [workflowId, TEST_PRESC_OLD],
    );
    expect(res.rows[0]?.status).toBe("skipped");
  });

  test("getPendingEvents — returns pending event with patient_id, phone, name", async () => {
    const rows = await getPendingEvents("prescription_delivery", { ignoreSchedule: true });
    const found = rows.find((r) => r.workflow_id === workflowId);
    expect(found).toBeDefined();
    expect(found?.patient_id).toBe(TEST_CLIENT_ID);
    expect(found?.client_phone_normalized).toBe(TEST_PHONE);
    expect(typeof found?.client_full_name).toBe("string");

    // Save the event id for status transition tests
    deliveryEventId = found!.id;
  });

  test("markEventRunning / markEventDone — status transitions", async () => {
    await markEventRunning(deliveryEventId);
    const r1 = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE id = $1", [deliveryEventId],
    );
    expect(r1.rows[0]?.status).toBe("running");

    await markEventDone(deliveryEventId);
    const r2 = await query<{ status: string; executed_at: unknown }>(
      "SELECT status, executed_at FROM patient_workflow_events WHERE id = $1", [deliveryEventId],
    );
    expect(r2.rows[0]?.status).toBe("done");
    expect(r2.rows[0]?.executed_at).not.toBeNull();
  });

  test("markEventFailed — status=failed, payload.error set", async () => {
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
    expect(row?.status).toBe("failed");
    expect((row?.payload?.["error"] as string)).toContain("Zalo delivery failed");
  });

  test("markEventSkipped — status=skipped", async () => {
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
    expect(res.rows[0]?.status).toBe("skipped");
  });
});
