/**
 * F5 — rebuild `clients.tags` from patient_workflow_events, end to end.
 *
 * Seeds a client + workflow + the events of one prescription cycle, runs
 * `rebuildAllClientTags`, and asserts the derived `clients.tags` (a TEXT[] column) matches
 * `deriveTags` of that cycle. Also proves the rebuild is idempotent (a second run yields
 * the identical array — the whole point of a rebuildable cache) and that the NEWEST cycle
 * wins when a client has more than one.
 *
 * Uses BN99TAG / DT99TAG seed codes so it never collides with vietmis data.
 *
 * Run: npx vitest run --project=integration tests/integration/delivery/tags-rebuild.test.ts
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { v7 as uuidv7 } from "uuid";
import { query } from "../../../src/db/client";
import { rebuildAllClientTags } from "../../../src/services/delivery/tags-rebuild";
import type { WorkflowEventStatus } from "../../../src/shared/schema";

const PATIENT_PREFIX = "BN99TAG";
const PRESC_PREFIX   = "DT99TAG";

interface SeedEvent {
  eventType: string;
  status:    WorkflowEventStatus;
  createdAt?: Date;
}

/** Seed a client + its workflow + one prescription cycle's events. */
async function seedClientWithCycle(
  patientCode: string,
  prescriptionCode: string,
  events: SeedEvent[],
): Promise<string> {
  const clientId   = uuidv7();
  const workflowId = uuidv7();
  await query(
    `INSERT INTO clients (id, patient_code, full_name) VALUES ($1, $2, 'Tags Tester')`,
    [clientId, patientCode],
  );
  await query(
    `INSERT INTO patient_workflows (id, patient_id, patient_code) VALUES ($1, $2, $3)`,
    [workflowId, clientId, patientCode],
  );
  for (const ev of events) {
    await query(
      `INSERT INTO patient_workflow_events
         (id, workflow_id, prescription_code, event_type, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [uuidv7(), workflowId, prescriptionCode, ev.eventType, ev.status, ev.createdAt ?? new Date()],
    );
  }
  return clientId;
}

/** Add another prescription cycle to an EXISTING client's workflow. */
async function addCycle(
  patientCode: string,
  prescriptionCode: string,
  events: SeedEvent[],
): Promise<void> {
  const wf = await query<{ id: string }>(
    `SELECT id FROM patient_workflows WHERE patient_code = $1`,
    [patientCode],
  );
  const workflowId = wf.rows[0]!.id;
  for (const ev of events) {
    await query(
      `INSERT INTO patient_workflow_events
         (id, workflow_id, prescription_code, event_type, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [uuidv7(), workflowId, prescriptionCode, ev.eventType, ev.status, ev.createdAt ?? new Date()],
    );
  }
}

async function tagsOf(patientCode: string): Promise<string[]> {
  const r = await query<{ tags: string[] }>(
    `SELECT tags FROM clients WHERE patient_code = $1`,
    [patientCode],
  );
  return r.rows[0]!.tags;
}

async function cleanup(): Promise<void> {
  await query("DELETE FROM patient_workflow_events WHERE prescription_code LIKE $1", [`${PRESC_PREFIX}%`]);
  await query("DELETE FROM patient_workflows WHERE patient_code LIKE $1", [`${PATIENT_PREFIX}%`]);
  await query("DELETE FROM clients WHERE patient_code LIKE $1", [`${PATIENT_PREFIX}%`]);
}

describe("tags-rebuild (F5)", () => {
  beforeEach(cleanup);
  afterEach(cleanup);

  it("writes derived tags onto the client row from the newest cycle's events", async () => {
    await seedClientWithCycle(`${PATIENT_PREFIX}01`, `${PRESC_PREFIX}02`, [
      { eventType: "prescription_delivery", status: "done" },
      { eventType: "return_reminder", status: "pending" },
    ]);

    const r = await rebuildAllClientTags();
    expect(r.updated).toBeGreaterThanOrEqual(1);
    expect(await tagsOf(`${PATIENT_PREFIX}01`)).toEqual(["cycle:active", "stage:prescription_delivery"]);
  });

  it("is idempotent — a second rebuild yields the identical array", async () => {
    await seedClientWithCycle(`${PATIENT_PREFIX}03`, `${PRESC_PREFIX}04`, [
      { eventType: "post_checkup", status: "done" },
    ]);

    await rebuildAllClientTags();
    const first = await tagsOf(`${PATIENT_PREFIX}03`);
    await rebuildAllClientTags();
    const second = await tagsOf(`${PATIENT_PREFIX}03`);

    expect(first).toEqual(["cycle:complete", "stage:post_checkup"]);
    expect(second).toEqual(first);
  });

  it("derives tags from the NEWEST cycle when a client has more than one", async () => {
    const patientCode = `${PATIENT_PREFIX}05`;
    const older = new Date(Date.now() - 10 * 86_400_000);
    const newer = new Date();
    // Older cycle: fully complete.
    await seedClientWithCycle(patientCode, `${PRESC_PREFIX}OLD`, [
      { eventType: "post_checkup", status: "done", createdAt: older },
    ]);
    // Newer cycle: still in flight (a failed send).
    await addCycle(patientCode, `${PRESC_PREFIX}NEW`, [
      { eventType: "prescription_delivery", status: "failed", createdAt: newer },
    ]);

    await rebuildAllClientTags();
    // Only the newer cycle drives the tags.
    expect(await tagsOf(patientCode)).toEqual(["send:failed"]);
  });
});
