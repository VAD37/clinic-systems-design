/**
 * F5 — events orphaned by client deletion must not sit pending forever.
 *
 * getPendingEvents uses INNER JOIN clients. If a clients row is deleted (manual
 * cleanup, integrity-check, NocoDB action) while patient_workflow_events rows
 * still exist, the events vanish from the drainer. They never fire and never
 * fail; they accumulate as 'pending' indefinitely. The fix:
 *   1. LEFT JOIN clients so the row is still visible to a sweeper.
 *   2. New helper failOrphanedPendingEvents() that marks events with no live
 *      client (or no live workflow) as 'failed' so the row is terminal.
 *
 * Run: npx vitest run --project=integration tests/integration/workflows/orphan-events-db.test.ts
 */

import { describe, test, expect, beforeEach, afterAll } from "vitest";
import { query, closePool } from "../../setup/helpers";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  getPendingEvents,
  failOrphanedPendingEvents,
} from "../../../src/shared/db/workflows";

const TEST_CLIENT_ID    = "01960000-0000-7000-0000-000099005005";
const TEST_PATIENT_CODE = "BN991005005";
const TEST_PRESC_CODE   = "DT991005005";
const TEST_PHONE        = "+84900000000";

async function seed(): Promise<string> {
  await query(
    `INSERT INTO clients (id, full_name, phone_normalized, tags, created_at, updated_at)
     VALUES ($1, 'F5 Orphan Test', $2, '{}', NOW(), NOW())
     ON CONFLICT (id) DO UPDATE SET phone_normalized = EXCLUDED.phone_normalized`,
    [TEST_CLIENT_ID, TEST_PHONE],
  );
  await query(
    `INSERT INTO vietmis_patients (patient_code, full_name, client_id, phone_normalized)
     VALUES ($1, 'F5 Orphan Test', $2, $3)
     ON CONFLICT (patient_code) DO UPDATE SET client_id = EXCLUDED.client_id`,
    [TEST_PATIENT_CODE, TEST_CLIENT_ID, TEST_PHONE],
  );
  await query(
    `INSERT INTO vietmis_prescriptions (prescription_code, patient_code, last_synced_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (prescription_code) DO NOTHING`,
    [TEST_PRESC_CODE, TEST_PATIENT_CODE],
  );

  const workflowId = await upsertPatientWorkflow({
    patientId:   TEST_CLIENT_ID,
    patientCode: TEST_PATIENT_CODE,
  });

  await createWorkflowEvent({
    workflowId,
    prescriptionCode: TEST_PRESC_CODE,
    eventType:        "prescription_delivery",
    payload:          { next_exam_date_iso: "2026-06-01T00:00:00.000Z" },
    scheduledAt:      new Date(),
  });

  return workflowId;
}

async function cleanup(): Promise<void> {
  await query("DELETE FROM patient_workflow_events WHERE prescription_code = $1", [TEST_PRESC_CODE]);
  await query("DELETE FROM patient_workflows WHERE patient_code = $1", [TEST_PATIENT_CODE]);
  await query("DELETE FROM vietmis_prescriptions WHERE prescription_code = $1", [TEST_PRESC_CODE]);
  await query("DELETE FROM vietmis_patients WHERE patient_code = $1", [TEST_PATIENT_CODE]);
  await query("DELETE FROM clients WHERE id = $1", [TEST_CLIENT_ID]);
}

afterAll(async () => {
  await cleanup();
  await closePool();
});

describe("orphan events drain (F5)", () => {
  beforeEach(async () => {
    await cleanup();
  });

  test("baseline: event with live client appears in getPendingEvents", async () => {
    await seed();

    const events = await getPendingEvents("prescription_delivery", { ignoreSchedule: true });
    const mine = events.find((e) => e.prescription_code === TEST_PRESC_CODE);
    expect(mine).toBeDefined();
    expect(mine?.client_phone_normalized).toBe(TEST_PHONE);
  });

  test("LEFT JOIN clients: event still visible when client row is deleted", async () => {
    const workflowId = await seed();

    // Delete the client mid-cycle. workflow + event remain.
    await query(
      "UPDATE patient_workflows SET patient_id = NULL WHERE id = $1",
      [workflowId],
    );
    await query("DELETE FROM clients WHERE id = $1", [TEST_CLIENT_ID]);

    const events = await getPendingEvents("prescription_delivery", { ignoreSchedule: true });
    const mine = events.find((e) => e.prescription_code === TEST_PRESC_CODE);
    expect(mine).toBeDefined();
    // Recipient fields are null but the row is reachable so a sweeper can see it.
    expect(mine?.client_full_name).toBeNull();
    expect(mine?.client_phone_normalized).toBeNull();
  });

  test("failOrphanedPendingEvents: marks events with no live client as failed", async () => {
    const workflowId = await seed();

    await query(
      "UPDATE patient_workflows SET patient_id = NULL WHERE id = $1",
      [workflowId],
    );
    await query("DELETE FROM clients WHERE id = $1", [TEST_CLIENT_ID]);

    const swept = await failOrphanedPendingEvents();
    expect(swept).toBeGreaterThan(0);

    const status = await query<{ status: string; payload: Record<string, unknown> }>(
      "SELECT status, payload FROM patient_workflow_events WHERE prescription_code = $1",
      [TEST_PRESC_CODE],
    );
    expect(status.rows[0]?.status).toBe("failed");
    expect(String(status.rows[0]?.payload?.["error"] ?? "")).toMatch(/orphan/i);

    // Subsequent calls are idempotent — the row is no longer pending.
    const swept2 = await failOrphanedPendingEvents();
    expect(swept2).toBe(0);
  });

  test("failOrphanedPendingEvents: leaves live events alone", async () => {
    await seed();

    const swept = await failOrphanedPendingEvents();
    expect(swept).toBe(0);

    const status = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE prescription_code = $1",
      [TEST_PRESC_CODE],
    );
    expect(status.rows[0]?.status).toBe("pending");
  });
});
