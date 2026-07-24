/**
 * F3 — integration test for the workflow producer cutover.
 *
 * The prescription_delivery handler must enqueue an outbox_messages row IN THE
 * SAME TRANSACTION as it advances the event to 'done' (Invariant 7), while the
 * notifications_enabled gate stays producer-side (Invariant 6) and a re-drive is
 * idempotent on the stable dedup_key.
 *
 * Uses BN99…/DT99… codes so it never collides with vietmis data.
 *
 * Run: npx vitest run --project=workflows tests/integration/workflows/producers-enqueue.test.ts
 */

import { describe, test, expect, beforeEach, afterAll } from "vitest";
import { query, closePool } from "../../setup/helpers";
import { ensureOutboxTable } from "../../../src/shared/db/outbox";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  getPendingEvents,
} from "../../../src/shared/db/workflows";
import type { WorkflowEventWithPatient } from "../../../src/shared/db/workflows";
import { handlePrescriptionDelivery } from "../../../src/services/workflows/handle-prescription-delivery";

// ── Seed constants ────────────────────────────────────────────────────────────

const CLIENT_ID       = "01960000-0000-7000-0000-000099f3a001";
const PATIENT_CODE    = "BN99F3A001";
const PRESC_CODE      = "DT99F3A001";
const PHONE           = "+84900000000";

// A second patient with no phone and no zaloId (the "no recipient" case).
const CLIENT_ID_NR    = "01960000-0000-7000-0000-000099f3a002";
const PATIENT_CODE_NR = "BN99F3A002";
const PRESC_CODE_NR   = "DT99F3A002";

const NEXT_EXAM = new Date(Date.now() + 14 * 86400_000);
const DEDUP     = `workflow_event:${PRESC_CODE}:prescription_delivery`;

// ── Helpers ───────────────────────────────────────────────────────────────────

async function setNotifications(enabled: boolean): Promise<void> {
  await query(
    `INSERT INTO settings (key_name, enabled, description)
     VALUES ('notifications_enabled', $1, 'test')
     ON CONFLICT (key_name) DO UPDATE SET enabled = $1`,
    [enabled],
  );
}

async function cleanup(): Promise<void> {
  await query("DELETE FROM outbox_messages WHERE aggregate_id IN ($1, $2)", [PRESC_CODE, PRESC_CODE_NR]);
  await query(
    "DELETE FROM patient_workflow_events WHERE workflow_id IN (SELECT id FROM patient_workflows WHERE patient_code IN ($1, $2))",
    [PATIENT_CODE, PATIENT_CODE_NR],
  );
  await query("DELETE FROM patient_workflows WHERE patient_code IN ($1, $2)", [PATIENT_CODE, PATIENT_CODE_NR]);
  await query("DELETE FROM vietmis_prescriptions WHERE patient_code IN ($1, $2)", [PATIENT_CODE, PATIENT_CODE_NR]);
  await query("DELETE FROM vietmis_patients WHERE patient_code IN ($1, $2)", [PATIENT_CODE, PATIENT_CODE_NR]);
  await query("DELETE FROM clients WHERE id IN ($1, $2)", [CLIENT_ID, CLIENT_ID_NR]);
}

async function seedWithRecipient(): Promise<void> {
  await query(
    `INSERT INTO clients (id, full_name, phone_normalized, tags, created_at, updated_at)
     VALUES ($1, 'F3a Patient', $2, '{}', NOW(), NOW())
     ON CONFLICT (id) DO NOTHING`,
    [CLIENT_ID, PHONE],
  );
  await query(
    `INSERT INTO vietmis_patients (patient_code, full_name, client_id)
     VALUES ($1, 'F3a Patient', $2)
     ON CONFLICT (patient_code) DO NOTHING`,
    [PATIENT_CODE, CLIENT_ID],
  );
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, next_exam_date_at, created_at, last_synced_at)
     VALUES ($1, $2, $3, NOW(), NOW())
     ON CONFLICT (prescription_code) DO NOTHING`,
    [PRESC_CODE, PATIENT_CODE, NEXT_EXAM],
  );
}

async function seedNoRecipient(): Promise<void> {
  // clients row with NULL phone + NULL zalo_contact_id, and vietmis_patients with
  // NULL phone_normalized — so getPendingEvents' COALESCE resolves to no recipient.
  await query(
    `INSERT INTO clients (id, full_name, phone_normalized, zalo_contact_id, tags, created_at, updated_at)
     VALUES ($1, 'F3a NoRecipient', NULL, NULL, '{}', NOW(), NOW())
     ON CONFLICT (id) DO NOTHING`,
    [CLIENT_ID_NR],
  );
  await query(
    `INSERT INTO vietmis_patients (patient_code, full_name, client_id, phone_normalized)
     VALUES ($1, 'F3a NoRecipient', $2, NULL)
     ON CONFLICT (patient_code) DO NOTHING`,
    [PATIENT_CODE_NR, CLIENT_ID_NR],
  );
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, next_exam_date_at, created_at, last_synced_at)
     VALUES ($1, $2, $3, NOW(), NOW())
     ON CONFLICT (prescription_code) DO NOTHING`,
    [PRESC_CODE_NR, PATIENT_CODE_NR, NEXT_EXAM],
  );
}

async function createAndFetchDelivery(
  patientCode: string,
  clientId: string,
  prescCode: string,
): Promise<WorkflowEventWithPatient> {
  const workflowId = await upsertPatientWorkflow({ patientId: clientId, patientCode });
  await createWorkflowEvent({
    workflowId,
    prescriptionCode: prescCode,
    eventType:        "prescription_delivery",
    payload:          { next_exam_date_iso: NEXT_EXAM.toISOString() },
    scheduledAt:      new Date(),
  });
  const events = await getPendingEvents("prescription_delivery", {
    byDate: new Date(),
    prescriptionCode: prescCode,
  });
  const ev = events.find((e) => e.prescription_code === prescCode);
  if (!ev) throw new Error(`seed: delivery event not found for ${prescCode}`);
  return ev;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("producers-enqueue (F3)", () => {
  beforeEach(async () => {
    await cleanup();
    await ensureOutboxTable();
    await seedWithRecipient();
    await seedNoRecipient();
    await setNotifications(true);
  });

  afterAll(async () => {
    await cleanup();
    await setNotifications(true);
    await closePool();
  });

  test("notifications ON → one pending outbox row + event 'done' in one txn", async () => {
    const ev = await createAndFetchDelivery(PATIENT_CODE, CLIENT_ID, PRESC_CODE);

    await handlePrescriptionDelivery(ev);

    const ob = await query<{ status: string; channel: string; template_id: string | null; kind: string }>(
      "SELECT status, channel, template_id, payload->>'kind' AS kind FROM outbox_messages WHERE dedup_key = $1",
      [DEDUP],
    );
    expect(ob.rows).toHaveLength(1);
    expect(ob.rows[0]!.status).toBe("pending");
    expect(ob.rows[0]!.kind).toBe("template");
    expect(ob.rows[0]!.channel).toBe("zbs");        // phone present, no zaloId → ZBS
    expect(ob.rows[0]!.template_id).toBe("611469"); // examConfirm

    const evStatus = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE id = $1",
      [ev.id],
    );
    expect(evStatus.rows[0]!.status).toBe("done");
  });

  test("notifications OFF → event 'skipped', NO outbox row (Invariant 6)", async () => {
    await setNotifications(false);
    const ev = await createAndFetchDelivery(PATIENT_CODE, CLIENT_ID, PRESC_CODE);

    await handlePrescriptionDelivery(ev);

    const n = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = $1",
      [DEDUP],
    );
    expect(n.rows[0]!.n).toBe(0);

    const evStatus = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE id = $1",
      [ev.id],
    );
    expect(evStatus.rows[0]!.status).toBe("skipped");
  });

  test("no recipient → event 'skipped' (no-fault), NO outbox row", async () => {
    const ev = await createAndFetchDelivery(PATIENT_CODE_NR, CLIENT_ID_NR, PRESC_CODE_NR);

    await handlePrescriptionDelivery(ev);

    const n = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM outbox_messages WHERE aggregate_id = $1",
      [PRESC_CODE_NR],
    );
    expect(n.rows[0]!.n).toBe(0);

    const evStatus = await query<{ status: string }>(
      "SELECT status FROM patient_workflow_events WHERE id = $1",
      [ev.id],
    );
    expect(evStatus.rows[0]!.status).toBe("skipped");
  });

  test("re-running the handler is idempotent — exactly one outbox row (dedup_key)", async () => {
    const ev = await createAndFetchDelivery(PATIENT_CODE, CLIENT_ID, PRESC_CODE);

    await handlePrescriptionDelivery(ev);
    // Re-drive the same event — the stable dedup_key must make the enqueue a no-op
    // (ON CONFLICT (dedup_key) DO NOTHING), so still exactly one row.
    await handlePrescriptionDelivery(ev);

    const n = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = $1",
      [DEDUP],
    );
    expect(n.rows[0]!.n).toBe(1);
  });
});
