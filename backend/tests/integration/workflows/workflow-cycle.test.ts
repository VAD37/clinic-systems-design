/**
 * Integration tests for patient workflow event cycle.
 *
 * Migrated from: src/services/workflows/__tests__/run-workflow-cycle-test.ts
 * Run: npx vitest run tests/integration/workflows/workflow-cycle.test.ts
 *
 * Tests all stages of the cycle with mock Zalo delivery and fast-forwarded scheduling.
 */

import { describe, test, expect, beforeEach, afterAll } from "vitest";
import { query, closePool, createMockZaloSend } from "../../setup/helpers";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  hasWorkflowEvent,
  supersedePendingEvents,
  getPendingEvents,
  skipOrphanedPendingEvents,
} from "../../../src/shared/db/workflows";
import { handlePrescriptionDelivery } from "../../../src/services/workflows/handle-prescription-delivery";
import { handleReturnReminder }  from "../../../src/services/workflows/handle-return-reminder";
import { handlePostCheckup }          from "../../../src/services/workflows/handle-post-checkup";
import { runWorkflowForPrescription } from "../../../src/services/workflows/run-workflow";
import { ensureOutboxTable } from "../../../src/shared/db/outbox";

// ── Mock data constants ───────────────────────────────────────────────────────

const TEST_CLIENT_ID    = "01960000-0000-7000-0000-000099000099";
const TEST_PATIENT_CODE = "BN990101999";
const TEST_PRESC_CODE   = "DT990101001";
const TEST_PRESC_CODE2  = "DT990101002";
const TEST_PHONE        = "+84900000000";

// Dates are RELATIVE to now. Hardcoded calendar dates rotted this test: once the
// fixed 2026-06 dates fell behind the run date, the prescription read as >24h old
// (stale guard) with a past revisit, so the handler correctly skipped the whole
// cycle and enqueued nothing — failing every outbox assertion. Keep it fresh.
const BASELINE_DATE  = new Date();                            // prescription created "now" → not stale
const OLD_SYNC_DATE  = new Date("2025-01-01T00:00:00Z");      // last_synced far past — irrelevant to staleness
const NEXT_EXAM_DATE = new Date(Date.now() + 7 * 86_400_000); // revisit 7 days out → upcoming
const NEXT_EXAM_ISO  = NEXT_EXAM_DATE.toISOString();

// ── Seed / cleanup ────────────────────────────────────────────────────────────

async function seed(): Promise<void> {
  await query(
    `INSERT INTO clients (id, full_name, phone_normalized, tags, created_at, updated_at)
     VALUES ($1, 'Test Workflow Patient', $2, '{}', NOW(), NOW())
     ON CONFLICT (id) DO NOTHING`,
    [TEST_CLIENT_ID, TEST_PHONE],
  );
  await query(
    `INSERT INTO vietmis_patients (patient_code, full_name, client_id)
     VALUES ($1, 'Test Workflow Patient', $2)
     ON CONFLICT (patient_code) DO NOTHING`,
    [TEST_PATIENT_CODE, TEST_CLIENT_ID],
  );
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, next_exam_date_at, created_at, last_synced_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (prescription_code) DO NOTHING`,
    [TEST_PRESC_CODE, TEST_PATIENT_CODE, NEXT_EXAM_DATE, BASELINE_DATE, OLD_SYNC_DATE],
  );
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, next_exam_date_at, created_at, last_synced_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (prescription_code) DO NOTHING`,
    [
      TEST_PRESC_CODE2,
      TEST_PATIENT_CODE,
      new Date(Date.now() + 21 * 86_400_000), // next_exam_date_at — further out than presc1
      new Date(),                             // created_at — fresh
      OLD_SYNC_DATE,
    ],
  );
  await query(
    `INSERT INTO vietmis_prescription_medicines
       (prescription_code, sort_order, name, quantity, unit, usage)
     VALUES ($1, 0, 'Paracetamol 500mg', 20, 'viên', '2 viên/ngày')
     ON CONFLICT (prescription_code, sort_order) DO NOTHING`,
    [TEST_PRESC_CODE],
  );
}

async function cleanup(): Promise<void> {
  await query("DELETE FROM outbox_messages WHERE aggregate_id IN ($1, $2)", [TEST_PRESC_CODE, TEST_PRESC_CODE2]);
  await query("DELETE FROM patient_workflow_events WHERE workflow_id IN (SELECT id FROM patient_workflows WHERE patient_code = $1)", [TEST_PATIENT_CODE]);
  await query("DELETE FROM patient_workflows WHERE patient_code = $1", [TEST_PATIENT_CODE]);
  await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code IN ($1, $2)", [TEST_PRESC_CODE, TEST_PRESC_CODE2]);
  await query("DELETE FROM vietmis_prescriptions WHERE patient_code = $1", [TEST_PATIENT_CODE]);
  await query("DELETE FROM vietmis_patients WHERE patient_code = $1", [TEST_PATIENT_CODE]);
  await query("DELETE FROM clients WHERE id = $1", [TEST_CLIENT_ID]);
}

// ── Helper ────────────────────────────────────────────────────────────────────

async function setEventDue(eventId: string): Promise<void> {
  await query(
    "UPDATE patient_workflow_events SET scheduled_at = NOW() - INTERVAL '1 minute' WHERE id = $1",
    [eventId],
  );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("workflow-cycle", () => {
  beforeEach(async () => {
    await cleanup();
    await seed();
    await ensureOutboxTable();
  });

  afterAll(async () => {
    await cleanup();
    await closePool();
  });

  test("full cycle: delivery → reminder → post_checkup", async () => {
    const sent: Array<{ to: string | null; text: string }> = [];
    const mockZalo = createMockZaloSend(sent);

    // 1a. Upsert workflow + create prescription_delivery event
    const workflowId = await upsertPatientWorkflow({
      patientId:   TEST_CLIENT_ID,
      patientCode: TEST_PATIENT_CODE,
    });
    expect(typeof workflowId).toBe("string");
    expect(workflowId.length).toBeGreaterThan(0);

    await createWorkflowEvent({
      workflowId,
      prescriptionCode: TEST_PRESC_CODE,
      eventType:        "prescription_delivery",
      payload:          { next_exam_date_iso: NEXT_EXAM_ISO },
      scheduledAt:      new Date(),
    });

    const deliveryEvents = await getPendingEvents("prescription_delivery", { byDate: new Date() });
    const mine = deliveryEvents.find((e) => e.prescription_code === TEST_PRESC_CODE);
    expect(mine).toBeDefined();

    // 1b. Fire prescription_delivery
    await handlePrescriptionDelivery(mine!, mockZalo);
    // Post-cutover: the handler enqueues an outbox row instead of sending inline.
    const deliveryOutbox = await query<{ id: string }>(
      "SELECT payload->'params'->>'id' AS id FROM outbox_messages WHERE dedup_key = $1",
      [`workflow_event:${TEST_PRESC_CODE}:prescription_delivery`],
    );
    expect(deliveryOutbox.rows).toHaveLength(1);
    expect(deliveryOutbox.rows[0]!.id).toBe(TEST_PRESC_CODE);

    const deliveryDone = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE id = $1", [mine!.id],
    );
    expect(deliveryDone.rows[0]?.status).toBe("done");

    // 1c. return_reminder should now exist
    const hasReminder = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "return_reminder");
    expect(hasReminder).toBe(true);

    // 1d. Fast-forward reminder and fire it
    const reminderRows = await query<{ id: string }>(
      "SELECT id FROM patient_workflow_events WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='return_reminder'",
      [workflowId, TEST_PRESC_CODE],
    );
    const reminderId = reminderRows.rows[0]!.id;
    await setEventDue(reminderId);

    const reminderEvents = await getPendingEvents("return_reminder", { byDate: new Date() });
    const reminderMine = reminderEvents.find((e) => e.prescription_code === TEST_PRESC_CODE);
    expect(reminderMine).toBeDefined();

    await handleReturnReminder(reminderMine!, mockZalo);
    const reminderOutbox = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = $1",
      [`workflow_event:${TEST_PRESC_CODE}:return_reminder`],
    );
    expect(reminderOutbox.rows[0]!.n).toBe(1);

    const reminderDone = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE id = $1", [reminderId],
    );
    expect(reminderDone.rows[0]?.status).toBe("done");

    // 1e. post_checkup should now exist
    const hasPostCheckup = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "post_checkup");
    expect(hasPostCheckup).toBe(true);

    // 1f. Fast-forward and fire post_checkup
    const postRows = await query<{ id: string }>(
      "SELECT id FROM patient_workflow_events WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='post_checkup'",
      [workflowId, TEST_PRESC_CODE],
    );
    const postId = postRows.rows[0]!.id;
    await setEventDue(postId);

    const postEvents = await getPendingEvents("post_checkup", { byDate: new Date() });
    const postMine = postEvents.find((e) => e.prescription_code === TEST_PRESC_CODE);
    expect(postMine).toBeDefined();

    await handlePostCheckup(postMine!, { zaloSend: mockZalo });
    const postOutbox = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = $1",
      [`workflow_event:${TEST_PRESC_CODE}:post_checkup`],
    );
    expect(postOutbox.rows[0]!.n).toBe(1);

    const postDone = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE id = $1", [postId],
    );
    expect(postDone.rows[0]?.status).toBe("done");
  });

  test("supersession: new prescription cancels old pending events", async () => {
    const workflowId = await upsertPatientWorkflow({
      patientId:   TEST_CLIENT_ID,
      patientCode: TEST_PATIENT_CODE,
    });

    // Simulate P1 cycle partially done: delivery done, reminder pending
    await createWorkflowEvent({
      workflowId,
      prescriptionCode: TEST_PRESC_CODE,
      eventType:        "prescription_delivery",
      payload:          { next_exam_date_iso: NEXT_EXAM_ISO },
      scheduledAt:      new Date(),
    });
    await query(
      "UPDATE patient_workflow_events SET status='done', executed_at=NOW() WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='prescription_delivery'",
      [workflowId, TEST_PRESC_CODE],
    );
    await createWorkflowEvent({
      workflowId,
      prescriptionCode: TEST_PRESC_CODE,
      eventType:        "return_reminder",
      payload:          { next_exam_date_iso: NEXT_EXAM_ISO },
      scheduledAt:      new Date(Date.now() + 86400 * 1000),
    });

    const p1ReminderBefore = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "return_reminder");
    expect(p1ReminderBefore).toBe(true);

    // Supersede with P2
    const skipped = await supersedePendingEvents(workflowId, TEST_PRESC_CODE2);
    expect(skipped).toBeGreaterThan(0);

    const p1ReminderStatus = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='return_reminder'",
      [workflowId, TEST_PRESC_CODE],
    );
    expect(p1ReminderStatus.rows[0]?.status).toBe("skipped");
  });

  test("disabled notifications: events marked skipped when notifications_enabled=false", async () => {
    const sent: Array<{ to: string | null; text: string }> = [];
    const mockZalo = createMockZaloSend(sent);

    await upsertPatientWorkflow({
      patientId:   TEST_CLIENT_ID,
      patientCode: TEST_PATIENT_CODE,
    });

    // Flip notifications off for this test only
    await query(
      `INSERT INTO settings (key_name, enabled, description)
       VALUES ('notifications_enabled', false, 'test')
       ON CONFLICT (key_name) DO UPDATE SET enabled = false`,
    );

    try {
      await createWorkflowEvent({
        workflowId:       await upsertPatientWorkflow({ patientId: TEST_CLIENT_ID, patientCode: TEST_PATIENT_CODE }),
        prescriptionCode: TEST_PRESC_CODE,
        eventType:        "post_checkup",
        payload:          {},
        scheduledAt:      new Date(),
      });

      const events = await getPendingEvents("post_checkup", { byDate: new Date() });
      const mine = events.find((e) => e.prescription_code === TEST_PRESC_CODE);
      expect(mine).toBeDefined();

      await handlePostCheckup(mine!, { zaloSend: mockZalo });

      const offOutbox = await query<{ n: number }>(
        "SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = $1",
        [`workflow_event:${TEST_PRESC_CODE}:post_checkup`],
      );
      expect(offOutbox.rows[0]!.n).toBe(0);

      const status = await query<{ status: string }>(
        "SELECT status FROM patient_workflow_events WHERE id = $1", [mine!.id],
      );
      expect(status.rows[0]?.status).toBe("skipped");
    } finally {
      // Restore notifications on so other tests aren't affected
      await query(
        `UPDATE settings SET enabled = true WHERE key_name = 'notifications_enabled'`,
      );
    }
  });

  test("null next_exam_date: cycle stops after delivery", async () => {
    const sent: Array<{ to: string | null; text: string }> = [];
    const mockZalo = createMockZaloSend(sent);

    // Set prescription to have null exam date
    await query(
      "UPDATE vietmis_prescriptions SET next_exam_date_at = NULL WHERE prescription_code = $1",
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
      payload:          { next_exam_date_iso: null },
      scheduledAt:      new Date(),
    });

    const events = await getPendingEvents("prescription_delivery", { byDate: new Date() });
    const mine = events.find((e) => e.prescription_code === TEST_PRESC_CODE);
    expect(mine).toBeDefined();

    await handlePrescriptionDelivery(mine!, mockZalo);

    const nullDateOutbox = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = $1",
      [`workflow_event:${TEST_PRESC_CODE}:prescription_delivery`],
    );
    expect(nullDateOutbox.rows[0]!.n).toBe(1);

    const deliveryStatus = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE id = $1", [mine!.id],
    );
    expect(deliveryStatus.rows[0]?.status).toBe("done");

    const hasReminder = await hasWorkflowEvent(workflowId, TEST_PRESC_CODE, "return_reminder");
    expect(hasReminder).toBe(false);
  });

  test("manual trigger via runWorkflowForPrescription", async () => {
    const sent: Array<{ to: string | null; text: string }> = [];
    const mockZalo = createMockZaloSend(sent);

    const result = await runWorkflowForPrescription(TEST_PRESC_CODE, {
      zaloSend: mockZalo,
    });
    expect(result.ok).toBe(true);
    const manualOutbox = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM outbox_messages WHERE aggregate_id = $1",
      [TEST_PRESC_CODE],
    );
    expect(manualOutbox.rows[0]!.n).toBeGreaterThanOrEqual(1);

    const deliveryExists = await query<{ status: string }>(
      `SELECT status FROM patient_workflow_events
        WHERE prescription_code = $1 AND event_type = 'prescription_delivery'
        ORDER BY created_at DESC LIMIT 1`,
      [TEST_PRESC_CODE],
    );
    expect(deliveryExists.rows.length).toBeGreaterThan(0);
  });

  test("skipOrphanedPendingEvents safety net", async () => {
    const workflowId = await upsertPatientWorkflow({
      patientId:   TEST_CLIENT_ID,
      patientCode: TEST_PATIENT_CODE,
    });

    // Create pending reminder for OLD prescription (P1) while P2 is the latest
    await createWorkflowEvent({
      workflowId,
      prescriptionCode: TEST_PRESC_CODE,
      eventType:        "return_reminder",
      payload:          { next_exam_date_iso: NEXT_EXAM_ISO },
      scheduledAt:      new Date(Date.now() + 86400 * 1000),
    });

    const skipped = await skipOrphanedPendingEvents();
    expect(skipped).toBeGreaterThan(0);

    const status = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE workflow_id=$1 AND prescription_code=$2 AND event_type='return_reminder'",
      [workflowId, TEST_PRESC_CODE],
    );
    expect(status.rows[0]?.status).toBe("skipped");
  });
});
