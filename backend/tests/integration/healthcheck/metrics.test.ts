/**
 * Integration tests for the Phase E monitor SQL views (services/healthcheck/metrics.ts).
 *
 * Exercises the real SQL — column names, status/event_type filters, bucketing — that
 * can't be unit-tested. Uses a delta approach (measure before/after seeding) so
 * pre-existing rows in the shared clinic_test DB don't make assertions brittle, and
 * every test cleans up the rows it created.
 *
 * Requires Postgres reachable (globalSetup tests/setup/setup-db.ts).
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
import {
  ensureMetricViews,
  getWeeklyNewPatients,
  getDailyMessages,
  getJobHealth,
  getWorkflowBacklog,
} from "../../../src/services/healthcheck/metrics";

const CLIENT_ID = "01960000-0000-7000-0000-0000990c0001";
const PATIENT_CODE = "BN990c01001";
const TEST_JOB = "monitor-metrics-test-job"; // synthetic job_name — never collides with real crons

/** VN-local calendar day of `d` as "YYYY-MM-DD" (matches the view's day bucket). */
function vnDay(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(d);
}

async function cleanup(): Promise<void> {
  await query(
    `DELETE FROM patient_workflow_events
       WHERE workflow_id IN (SELECT id FROM patient_workflows WHERE patient_id = $1)`,
    [CLIENT_ID],
  );
  await query("DELETE FROM patient_workflows WHERE patient_id = $1", [CLIENT_ID]);
  await query("DELETE FROM clients WHERE id = $1", [CLIENT_ID]);
  await query("DELETE FROM scheduler_run_log WHERE job_name = $1", [TEST_JOB]);
}

describe("monitor metric views", () => {
  let workflowId: string;

  beforeAll(async () => {
    await ensureMetricViews(); // idempotent — also confirms the DDL applies cleanly
    await cleanup();
    await query(
      `INSERT INTO clients
         (id, patient_code, full_name, phone_normalized, tags, created_at, updated_at)
       VALUES ($1, $2, 'Monitor Metrics Test', '+84900000000', '{}', NOW(), NOW())
       ON CONFLICT (id) DO NOTHING`,
      [CLIENT_ID, PATIENT_CODE],
    );
    workflowId = await upsertPatientWorkflow({ patientId: CLIENT_ID, patientCode: PATIENT_CODE });
  });

  afterAll(async () => {
    await cleanup();
    await closePool();
  });

  test("v_weekly_new_patients: 12 zero-filled weeks, newest-first, counts the new client this week", async () => {
    const rows = await getWeeklyNewPatients();
    expect(rows.length).toBe(12);
    // Newest-first ordering.
    expect(rows[0]!.weekStart >= rows[1]!.weekStart).toBe(true);

    // The client inserted in beforeAll (created_at NOW()) lands in the current week (index 0).
    const before = rows[0]!.newPatients;
    const c2 = "01960000-0000-7000-0000-0000990c0002";
    await query(
      `INSERT INTO clients (id, patient_code, full_name, tags, created_at, updated_at)
       VALUES ($1, 'BN990c01002', 'Monitor Wk Test', '{}', NOW(), NOW())`,
      [c2],
    );
    try {
      const after = await getWeeklyNewPatients();
      expect(after[0]!.newPatients - before).toBe(1);
      expect(after[0]!.isoWeek).toMatch(/^\d{4}-W\d{2}$/);
    } finally {
      await query("DELETE FROM clients WHERE id = $1", [c2]);
    }
  });

  test("v_daily_messages: done/failed/skipped counted for today's VN day", async () => {
    const today = vnDay(new Date());
    const findToday = async (): Promise<{ sent: number; failed: number; skipped: number }> => {
      const rows = await getDailyMessages();
      return rows.find((r) => r.day === today) ?? { sent: 0, failed: 0, skipped: 0 };
    };
    const before = await findToday();

    const done = await createWorkflowEvent({ workflowId, prescriptionCode: "DT990c0001", eventType: "prescription_delivery", payload: {} });
    await markEventDone(done);
    const fail = await createWorkflowEvent({ workflowId, prescriptionCode: "DT990c0002", eventType: "return_reminder", payload: {} });
    await markEventFailed(fail, "Zalo send failed: -137 out of balance");
    const skip = await createWorkflowEvent({ workflowId, prescriptionCode: "DT990c0003", eventType: "post_checkup", payload: {} });
    await markEventSkipped(skip);

    const after = await findToday();
    expect(after.sent - before.sent).toBe(1);
    expect(after.failed - before.failed).toBe(1);
    expect(after.skipped - before.skipped).toBe(1);
  });

  test("v_job_health: last-success age + 24h failure/run counts per job", async () => {
    const okAt = new Date(Date.now() - 10 * 60 * 1000); // 10 min ago
    const failAt = new Date(Date.now() - 5 * 60 * 1000); // 5 min ago
    await query(
      `INSERT INTO scheduler_run_log (job_name, started_at, finished_at, ok, duration_ms, error_msg)
       VALUES ($1, $2, $2, true, 100, NULL), ($1, $3, $3, false, 100, 'boom')`,
      [TEST_JOB, okAt, failAt],
    );

    const rows = await getJobHealth();
    const row = rows.find((r) => r.jobName === TEST_JOB);
    expect(row).toBeDefined();
    expect(row!.failures24h).toBe(1);
    expect(row!.runs24h).toBe(2);
    expect(row!.lastSuccessAgeSeconds).not.toBeNull();
    // ~600s ago, allow generous slack.
    expect(row!.lastSuccessAgeSeconds as number).toBeGreaterThan(300);
    expect(row!.lastSuccessAgeSeconds as number).toBeLessThan(3_600);
  });

  test("v_workflow_backlog: a pending event adds to the total", async () => {
    const total = async (): Promise<number> =>
      (await getWorkflowBacklog()).reduce((s, b) => s + b.pendingCount, 0);
    const before = await total();

    // createWorkflowEvent leaves status 'pending' by default (no mark*).
    await createWorkflowEvent({ workflowId, prescriptionCode: "DT990c0900", eventType: "prescription_delivery", payload: {} });

    const after = await total();
    expect(after - before).toBe(1);
    // The just-created event sits in the freshest bucket.
    const buckets = await getWorkflowBacklog();
    expect(buckets.some((b) => b.ageBucket === "0-1h" && b.pendingCount >= 1)).toBe(true);
  });
});
