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
  createWorkflow,
  markRunning,
  advanceStage,
  completeWorkflow,
  failStage,
  getPendingWorkflows,
  refreshClientTags,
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

const TEST_CLIENT_ID = "01960000-0000-7000-0000-000099000001";
const TEST_PHONE     = "+84900000099";

async function seed(): Promise<void> {
  await query(
    `INSERT INTO clients
       (id, full_name, phone_normalized, gender, tags, created_at, updated_at)
     VALUES ($1, 'Test Workflow Patient', $2, 'unknown', '{}', NOW(), NOW())
     ON CONFLICT (id) DO NOTHING`,
    [TEST_CLIENT_ID, TEST_PHONE],
  );
}

async function cleanup(): Promise<void> {
  await query(
    "DELETE FROM patient_workflows WHERE patient_id = $1",
    [TEST_CLIENT_ID],
  );
  await query("DELETE FROM clients WHERE id = $1", [TEST_CLIENT_ID]);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function testCreateWorkflow(): Promise<string> {
  console.log("\n[createWorkflow]");

  const scheduled = new Date(Date.now() + 60_000);  // 1 min from now
  const id = await createWorkflow({
    clientId:    TEST_CLIENT_ID,
    workflow:    "post_exam",
    stage:       "medicine_delivery",
    scheduledAt: scheduled,
    metadata:    { prescription_code: "DT990101001" },
  });

  assert("returns a UUID string", typeof id === "string" && id.length > 0, id);

  const res = await query<{ workflow: string; stage: string; status: string; metadata: Record<string, unknown> }>(
    "SELECT workflow, stage, status, metadata FROM patient_workflows WHERE id = $1",
    [id],
  );
  const row = res.rows[0];
  assert("workflow = post_exam",          row?.workflow === "post_exam");
  assert("stage = medicine_delivery",     row?.stage    === "medicine_delivery");
  assert("status = pending",              row?.status   === "pending");
  assert("metadata.prescription_code",   row?.metadata?.["prescription_code"] === "DT990101001");

  return id;
}

async function testMarkRunning(id: string): Promise<void> {
  console.log("\n[markRunning]");

  await markRunning(id);
  const res = await query<{ status: string }>(
    "SELECT status FROM patient_workflows WHERE id = $1", [id],
  );
  assert("status = running", res.rows[0]?.status === "running");
}

async function testAdvanceStage(id: string): Promise<void> {
  console.log("\n[advanceStage]");

  const scheduled = new Date(Date.now() + 86400_000);  // 1 day from now
  await advanceStage(id, "return_reminder", scheduled, {
    prescription_code:   "DT990101001",
    next_exam_date_unix: Math.floor(scheduled.getTime() / 1000),
  });

  const res = await query<{ stage: string; status: string; metadata: Record<string, unknown> }>(
    "SELECT stage, status, metadata FROM patient_workflows WHERE id = $1", [id],
  );
  const row = res.rows[0];
  assert("stage = return_reminder",        row?.stage  === "return_reminder");
  assert("status reset to pending",        row?.status === "pending");
  assert("metadata carries forward",       row?.metadata?.["prescription_code"] === "DT990101001");
}

async function testGetPendingWorkflows(): Promise<void> {
  console.log("\n[getPendingWorkflows]");

  // Create a workflow that is due immediately (no scheduledAt)
  const id2 = await createWorkflow({
    clientId: TEST_CLIENT_ID,
    workflow: "post_exam",
    stage:    "post_checkup",
    metadata: { prescription_code: "DT990101002" },
  });

  const rows = await getPendingWorkflows("post_exam");
  const found = rows.find((r) => r.id === id2);
  assert("returns pending immediate workflow", found !== undefined, `got ${rows.length} rows`);
  assert("includes client_phone_normalized",   found?.client_phone_normalized === TEST_PHONE);
  assert("includes client_full_name",          typeof found?.client_full_name === "string");

  // Cleanup id2
  await query("DELETE FROM patient_workflows WHERE id = $1", [id2]);
}

async function testCompleteWorkflow(id: string): Promise<void> {
  console.log("\n[completeWorkflow]");

  await completeWorkflow(id, { final_note: "all done" });
  const res = await query<{ status: string; metadata: Record<string, unknown> }>(
    "SELECT status, metadata FROM patient_workflows WHERE id = $1", [id],
  );
  const row = res.rows[0];
  assert("status = done",              row?.status === "done");
  assert("metadata includes note",     row?.metadata?.["final_note"] === "all done");
}

async function testFailStage(): Promise<void> {
  console.log("\n[failStage]");

  const id = await createWorkflow({
    clientId: TEST_CLIENT_ID,
    workflow: "post_exam",
    stage:    "medicine_delivery",
    metadata: { prescription_code: "DT990101003" },
  });

  await failStage(id, "Zalo delivery failed: user not found");

  const res = await query<{ status: string; metadata: Record<string, unknown> }>(
    "SELECT status, metadata FROM patient_workflows WHERE id = $1", [id],
  );
  const row = res.rows[0];
  assert("status = failed",          row?.status === "failed");
  assert("metadata.error persisted", (row?.metadata?.["error"] as string)?.includes("Zalo delivery failed"));

  await query("DELETE FROM patient_workflows WHERE id = $1", [id]);
}

async function testRefreshClientTags(): Promise<void> {
  console.log("\n[refreshClientTags]");

  // Create two pending workflows for the client
  const id1 = await createWorkflow({
    clientId: TEST_CLIENT_ID,
    workflow: "post_exam",
    stage:    "return_reminder",
    metadata: { prescription_code: "DT990101010" },
  });
  const id2 = await createWorkflow({
    clientId: TEST_CLIENT_ID,
    workflow: "post_exam",
    stage:    "post_checkup",
    metadata: { prescription_code: "DT990101011" },
  });

  await refreshClientTags(TEST_CLIENT_ID);

  const res = await query<{ tags: string[] }>(
    "SELECT tags FROM clients WHERE id = $1", [TEST_CLIENT_ID],
  );
  const tags = res.rows[0]?.tags ?? [];
  assert("tags include return_reminder",  tags.some((t) => t.includes("return_reminder")), JSON.stringify(tags));
  assert("tags include post_checkup",     tags.some((t) => t.includes("post_checkup")),    JSON.stringify(tags));

  await query("DELETE FROM patient_workflows WHERE id IN ($1, $2)", [id1, id2]);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`=== shared/db/workflows.ts integration tests (DB: ${dbName}) ===`);

  await cleanup();  // start clean
  await seed();

  try {
    const id = await testCreateWorkflow();
    await testMarkRunning(id);
    await testAdvanceStage(id);
    await testGetPendingWorkflows();
    await testCompleteWorkflow(id);
    await testFailStage();
    await testRefreshClientTags();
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
