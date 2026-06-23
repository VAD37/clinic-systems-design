/**
 * Integration tests for the healthcheck SQL collectors (probes.ts).
 *
 * Covers the two queries whose correctness can't be unit-tested (real SQL,
 * real columns/status values): the 24h Zalo done/failed counts and the
 * crawler last-run lookup. HTTP probes need live services and are exercised
 * by the --once smoke test, not here.
 *
 * Uses a delta approach (count before/after seeding) so pre-existing rows in
 * the shared clinic_test DB don't make the assertions brittle.
 */

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { query, closePool } from "../../setup/helpers";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  markEventDone,
  markEventFailed,
  markEventSkipped,
} from "../../../src/shared/db/workflows";
import { insertSchedulerRun } from "../../../src/shared/db/scheduler-log";
import { getZalo24hCounts, getCrawlerLastRunMs, getZaloRefreshStatus } from "../../../src/services/healthcheck/probes";

const CLIENT_ID = "01960000-0000-7000-0000-0000990b0001";
const PATIENT_CODE = "BN990b01001";
const PHONE = "+84900000000";

async function cleanup(): Promise<void> {
  await query(
    `DELETE FROM patient_workflow_events
       WHERE workflow_id IN (SELECT id FROM patient_workflows WHERE patient_id = $1)`,
    [CLIENT_ID],
  );
  await query("DELETE FROM patient_workflows WHERE patient_id = $1", [CLIENT_ID]);
  await query("DELETE FROM clients WHERE id = $1", [CLIENT_ID]);
}

describe("healthcheck collectors", () => {
  let workflowId: string;

  beforeAll(async () => {
    await cleanup();
    await query(
      `INSERT INTO clients
         (id, patient_code, full_name, phone_normalized, tags, created_at, updated_at)
       VALUES ($1, $2, 'Healthcheck Test Patient', $3, '{}', NOW(), NOW())
       ON CONFLICT (id) DO NOTHING`,
      [CLIENT_ID, PATIENT_CODE, PHONE],
    );
    workflowId = await upsertPatientWorkflow({ patientId: CLIENT_ID, patientCode: PATIENT_CODE });
  });

  afterAll(async () => {
    await cleanup();
    await closePool();
  });

  test("getZalo24hCounts counts done as delivered and failed as failed (skipped ignored)", async () => {
    const before = await getZalo24hCounts();

    // 2 delivered
    for (const code of ["DT990b0001", "DT990b0002"]) {
      const id = await createWorkflowEvent({
        workflowId, prescriptionCode: code, eventType: "prescription_delivery", payload: {},
      });
      await markEventDone(id);
    }
    // 3 failed (e.g. a billing/topup outage)
    for (const code of ["DT990b0003", "DT990b0004", "DT990b0005"]) {
      const id = await createWorkflowEvent({
        workflowId, prescriptionCode: code, eventType: "prescription_delivery", payload: {},
      });
      await markEventFailed(id, "Zalo send failed: -137 out of balance");
    }
    // 1 skipped — must not count as delivered or failed
    {
      const id = await createWorkflowEvent({
        workflowId, prescriptionCode: "DT990b0006", eventType: "prescription_delivery", payload: {},
      });
      await markEventSkipped(id);
    }

    const after = await getZalo24hCounts();
    expect(after.delivered - before.delivered).toBe(2);
    expect(after.failed - before.failed).toBe(3);
  });

  test("getCrawlerLastRunMs returns the most recent incremental-refresh start", async () => {
    await insertSchedulerRun({
      job_name: "cron-incremental-prescription-refresh",
      started_at: new Date(),
      finished_at: new Date(),
      ok: true,
      duration_ms: 1234,
      summary: null,
      error_msg: null,
    });

    const ms = await getCrawlerLastRunMs();
    expect(ms).not.toBeNull();
    // The row we just inserted is the newest, so the latest start is ~now.
    expect(Date.now() - (ms as number)).toBeLessThan(10_000);
  });

  test("getZaloRefreshStatus reports a healthy recent success", async () => {
    await insertSchedulerRun({
      job_name: "cron-zalo-token-refresh",
      started_at: new Date(),
      finished_at: new Date(),
      ok: true,
      duration_ms: 300,
      summary: null,
      error_msg: null,
    });

    const status = await getZaloRefreshStatus();
    expect(status.latestRunFailed).toBe(false);
    expect(status.latestError).toBeNull();
    expect(status.lastSuccessAtMs).not.toBeNull();
    expect(Date.now() - (status.lastSuccessAtMs as number)).toBeLessThan(10_000);
  });

  test("getZaloRefreshStatus surfaces the latest failure while preserving the last success time", async () => {
    // an earlier success, then a newer failed run on top of it
    const okAt = new Date(Date.now() - 60_000);
    await insertSchedulerRun({
      job_name: "cron-zalo-token-refresh",
      started_at: okAt,
      finished_at: okAt,
      ok: true,
      duration_ms: 300,
      summary: null,
      error_msg: null,
    });
    const failAt = new Date();
    await insertSchedulerRun({
      job_name: "cron-zalo-token-refresh",
      started_at: failAt,
      finished_at: failAt,
      ok: false,
      duration_ms: 300,
      summary: null,
      error_msg: "-14014 invalid refresh_token",
    });

    const status = await getZaloRefreshStatus();
    expect(status.latestRunFailed).toBe(true);
    expect(status.latestError).toContain("14014");
    // the last *success* is older than the failed run — a failure must not erase it
    expect(status.lastSuccessAtMs).not.toBeNull();
    expect(status.lastSuccessAtMs as number).toBeLessThan(failAt.getTime());
  });
});
