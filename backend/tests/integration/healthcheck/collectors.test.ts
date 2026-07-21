/**
 * Integration tests for the healthcheck SQL collectors (probes.ts).
 *
 * Covers the queries whose correctness can't be unit-tested (real SQL, real
 * columns/status values): the 24h Zalo done/failed counts, the crawler
 * last-SUCCESS lookup, and the last-successful-notification lookup. HTTP probes
 * need live services and are exercised by the --once smoke test, not here.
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
import {
  getZalo24hCounts,
  getCrawlerLastSuccessMs,
  getLastNotificationSuccessMs,
  getZaloRefreshStatus,
  getPrescriptionLastInsertMs,
  getCrawlerConsecutiveFailures,
  getVietmisLoginStatus,
} from "../../../src/services/healthcheck/probes";

const CLIENT_ID = "01960000-0000-7000-0000-0000990b0001";
const PATIENT_CODE = "BN990b01001";
const PHONE = "+84900000000";

// The job the crash-loop + login collectors read from.
const INCREMENTAL_JOB = "cron-incremental-prescription-refresh";
// Test run-log rows are stamped FAR in the future so they are always the newest rows in
// the shared clinic_test scheduler_run_log — the streak collectors count back from newest,
// so this makes the assertions independent of whatever leftover rows exist. Every test
// deletes its own rows by exact started_at in a finally block.
const FUTURE_BASE_MS = Date.now() + 24 * 60 * 60 * 1000;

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

  test("getCrawlerLastSuccessMs returns the last OK run, ignoring newer failures", async () => {
    // Regression for the 29-day headed-browser outage: the job ran every 5 min but
    // failed instantly, so a newest-row-any-status probe read it as fresh forever.
    const okAt = new Date(Date.now() - 60_000); // last good run, 1 min ago
    await insertSchedulerRun({
      job_name: "cron-incremental-prescription-refresh",
      started_at: okAt, finished_at: okAt, ok: true, duration_ms: 1234, summary: null, error_msg: null,
    });
    const failAt = new Date(); // a newer FAILED run on top
    await insertSchedulerRun({
      job_name: "cron-incremental-prescription-refresh",
      started_at: failAt, finished_at: failAt, ok: false, duration_ms: 200, summary: null,
      error_msg: "browserType.launch: Missing X server or $DISPLAY",
    });

    const ms = await getCrawlerLastSuccessMs();
    expect(ms).not.toBeNull();
    // The newer failure must NOT advance the freshness clock — we get the OK run's time.
    expect(ms as number).toBe(okAt.getTime());
  });

  test("getLastNotificationSuccessMs tracks only successful (done) sends, not skipped/failed", async () => {
    const doneId = await createWorkflowEvent({
      workflowId, prescriptionCode: "DT990b0100", eventType: "prescription_delivery", payload: {},
    });
    await markEventDone(doneId);

    const afterDone = await getLastNotificationSuccessMs();
    expect(afterDone).not.toBeNull();
    expect(Date.now() - (afterDone as number)).toBeLessThan(10_000);

    // Newer skipped + failed events must NOT advance the last-success time.
    const skipId = await createWorkflowEvent({
      workflowId, prescriptionCode: "DT990b0101", eventType: "return_reminder", payload: {},
    });
    await markEventSkipped(skipId);
    const failId = await createWorkflowEvent({
      workflowId, prescriptionCode: "DT990b0102", eventType: "post_checkup", payload: {},
    });
    await markEventFailed(failId, "Zalo send failed: -137 out of balance");

    const afterNonSuccess = await getLastNotificationSuccessMs();
    expect(afterNonSuccess).toBe(afterDone); // unchanged — only 'done' counts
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

  test("getPrescriptionLastInsertMs returns the newest first_synced_at (new-row insert time)", async () => {
    // Regression guard for the silent-empty-crawl probe: it must key off first_synced_at
    // (advances only on a brand-new row), never last_synced_at (advances on every upsert).
    const code = "DT990b0900";
    await query("DELETE FROM vietmis_prescriptions WHERE prescription_code = $1", [code]);
    await query(
      `INSERT INTO vietmis_prescriptions (prescription_code, patient_code, first_synced_at, last_synced_at)
         VALUES ($1, $2, NOW(), NOW())`,
      [code, PATIENT_CODE],
    );
    try {
      const ms = await getPrescriptionLastInsertMs();
      expect(ms).not.toBeNull();
      // The row we just inserted is the newest first_synced_at in the table.
      expect(Date.now() - (ms as number)).toBeLessThan(10_000);
    } finally {
      await query("DELETE FROM vietmis_prescriptions WHERE prescription_code = $1", [code]);
    }
  });

  test("getCrawlerConsecutiveFailures counts failures back to the last success", async () => {
    const inserted: Date[] = [];
    // Oldest of our batch is a success — the streak must stop there. Then 6 failures on top.
    const okAt = new Date(FUTURE_BASE_MS);
    inserted.push(okAt);
    await insertSchedulerRun({
      job_name: INCREMENTAL_JOB, started_at: okAt, finished_at: okAt, ok: true,
      duration_ms: 100, summary: null, error_msg: null,
    });
    for (let i = 1; i <= 6; i++) {
      const at = new Date(FUTURE_BASE_MS + i * 1000);
      inserted.push(at);
      await insertSchedulerRun({
        job_name: INCREMENTAL_JOB, started_at: at, finished_at: at, ok: false,
        duration_ms: 100, summary: null, error_msg: `browserType.launch failed (${i})`,
      });
    }
    try {
      expect(await getCrawlerConsecutiveFailures()).toBe(6);
    } finally {
      await query("DELETE FROM scheduler_run_log WHERE started_at = ANY($1)", [inserted]);
    }
  });

  test("getCrawlerConsecutiveFailures is 0 when the most recent run succeeded", async () => {
    const at = new Date(FUTURE_BASE_MS + 100_000);
    await insertSchedulerRun({
      job_name: INCREMENTAL_JOB, started_at: at, finished_at: at, ok: true,
      duration_ms: 100, summary: null, error_msg: null,
    });
    try {
      expect(await getCrawlerConsecutiveFailures()).toBe(0);
    } finally {
      await query("DELETE FROM scheduler_run_log WHERE started_at = $1 AND job_name = $2", [at, INCREMENTAL_JOB]);
    }
  });

  test("getVietmisLoginStatus counts consecutive login-tagged failures, stopping at a non-login run", async () => {
    const inserted: Date[] = [];
    const rows = [
      { off: 200_000, ok: true,  msg: null as string | null },                 // oldest: success
      { off: 201_000, ok: false, msg: "login rejected — credentials or form fields invalid" },
      { off: 202_000, ok: false, msg: "[crawler] could not find login page" }, // newest: login fail
    ];
    for (const r of rows) {
      const at = new Date(FUTURE_BASE_MS + r.off);
      inserted.push(at);
      await insertSchedulerRun({
        job_name: INCREMENTAL_JOB, started_at: at, finished_at: at, ok: r.ok,
        duration_ms: 100, summary: null, error_msg: r.msg,
      });
    }
    try {
      const status = await getVietmisLoginStatus();
      expect(status.consecutiveLoginFailures).toBe(2);
      expect(status.lastDetail?.toLowerCase()).toContain("login");
    } finally {
      await query("DELETE FROM scheduler_run_log WHERE started_at = ANY($1)", [inserted]);
    }
  });

  test("getVietmisLoginStatus ignores a generic (non-login) failure on top", async () => {
    const inserted: Date[] = [];
    const rows = [
      { off: 300_000, ok: false, msg: "login rejected" as string | null },       // older login fail
      { off: 301_000, ok: false, msg: "TimeoutError: navigation timed out" },     // newest: generic fail
    ];
    for (const r of rows) {
      const at = new Date(FUTURE_BASE_MS + r.off);
      inserted.push(at);
      await insertSchedulerRun({
        job_name: INCREMENTAL_JOB, started_at: at, finished_at: at, ok: r.ok,
        duration_ms: 100, summary: null, error_msg: r.msg,
      });
    }
    try {
      // The newest run is a non-login failure → the login streak is 0 (crash-loop probe
      // owns generic repeated failures; this check is login-specific).
      expect((await getVietmisLoginStatus()).consecutiveLoginFailures).toBe(0);
    } finally {
      await query("DELETE FROM scheduler_run_log WHERE started_at = ANY($1)", [inserted]);
    }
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
