/**
 * run-db-refresh-test.ts — DB unit test for created_date_raw / last_exam_date_raw upsert.
 *
 * Uses BN990101099 as the scratch-space patient (seed-space code, never a real vietmis patient).
 *
 * Tests:
 *   1. Insert BN260225002 with known initial date values
 *   2. Upsert with updated last_exam_date_raw → assert new value saved
 *   3. Upsert with null last_exam_date_raw → assert COALESCE keeps existing value
 *   4. Upsert with updated created_date_raw → assert new value saved
 *   5. Upsert with null created_date_raw → assert COALESCE keeps existing value
 *   6. Cleanup: DELETE BN260225002 from vietmis_patients
 *
 * No browser. No MinIO. Requires dev Postgres running.
 *
 * Run:
 *   cross-env DB_NAME=clinic_test npx tsx --env-file=../.env src/services/vietmis-crawler/integration/run-db-refresh-test.ts
 */

import { query, getPool, closePool } from "../../../db/client";

// ── Safety guard ──────────────────────────────────────────────────────────────

const dbName = process.env["DB_NAME"] ?? "clinic";
if (dbName !== "clinic_test") {
  console.error(`ABORT: DB_NAME=${dbName}. Run with: cross-env DB_NAME=clinic_test`);
  process.exit(1);
}

const TEST_CODE = "BN990101099";  // seed-space code — never a real vietmis patient

let failCount = 0;
function check(label: string, pass: boolean, detail = ""): void {
  const mark = pass ? "PASS" : "FAIL";
  console.log(`  [${mark}] ${label}${detail ? " — " + detail : ""}`);
  if (!pass) failCount++;
}

async function getRow(): Promise<Record<string, unknown> | null> {
  const res = await query(
    "SELECT patient_code, created_date_raw, last_exam_date_raw FROM vietmis_patients WHERE patient_code = $1",
    [TEST_CODE],
  );
  return (res.rows[0] as Record<string, unknown>) ?? null;
}

async function upsertRow(
  createdDateRaw: string | null,
  lastExamDateRaw: string | null,
): Promise<void> {
  await query(
    `INSERT INTO vietmis_patients
       (patient_code, full_name, created_date_raw, last_exam_date_raw, first_synced_at, last_synced_at)
     VALUES ($1, $2, $3, $4, NOW(), NOW())
     ON CONFLICT (patient_code) DO UPDATE SET
       created_date_raw    = COALESCE(EXCLUDED.created_date_raw,    vietmis_patients.created_date_raw),
       last_exam_date_raw  = COALESCE(EXCLUDED.last_exam_date_raw,  vietmis_patients.last_exam_date_raw),
       last_synced_at      = NOW()`,
    [TEST_CODE, "Test tên ()!@", createdDateRaw, lastExamDateRaw],
  );
}

async function deleteRow(): Promise<void> {
  await query("DELETE FROM vietmis_patients WHERE patient_code = $1", [TEST_CODE]);
}

async function run(): Promise<void> {
  console.log("\n══ DB Refresh Test — BN990101099 ══\n");

  // Ensure pool is open
  getPool();

  // ── Cleanup any leftover state first ────────────────────────────────────────
  console.log("── Pre-test cleanup ────────────────────────────────");
  await deleteRow();
  const preClean = await getRow();
  check("Pre-test: BN260225002 not in DB", preClean === null, preClean ? "still exists" : "ok");

  // ── Test 1: Initial insert ───────────────────────────────────────────────────
  console.log("\n── Test 1: Initial insert ──────────────────────────");
  await upsertRow("25/02/2026", "25/02/2026");
  const t1 = await getRow();
  check("Row inserted",             !!t1);
  check("created_date_raw = 25/02/2026", t1?.created_date_raw  === "25/02/2026", `got: "${t1?.created_date_raw}"`);
  check("last_exam_date_raw = 25/02/2026", t1?.last_exam_date_raw === "25/02/2026", `got: "${t1?.last_exam_date_raw}"`);

  // ── Test 2: Update last_exam_date_raw with new value ─────────────────────────
  console.log("\n── Test 2: Upsert with new last_exam_date_raw ──────");
  await upsertRow("25/02/2026", "01/03/2026");
  const t2 = await getRow();
  check("last_exam_date_raw updated to 01/03/2026", t2?.last_exam_date_raw === "01/03/2026", `got: "${t2?.last_exam_date_raw}"`);
  check("created_date_raw unchanged",               t2?.created_date_raw  === "25/02/2026", `got: "${t2?.created_date_raw}"`);

  // ── Test 3: Upsert with null last_exam_date_raw → COALESCE keeps existing ────
  console.log("\n── Test 3: Upsert with null last_exam_date_raw ─────");
  await upsertRow(null, null);
  const t3 = await getRow();
  check("COALESCE: last_exam_date_raw kept (not wiped by null)", t3?.last_exam_date_raw === "01/03/2026", `got: "${t3?.last_exam_date_raw}"`);
  check("COALESCE: created_date_raw kept (not wiped by null)",   t3?.created_date_raw  === "25/02/2026", `got: "${t3?.created_date_raw}"`);

  // ── Test 4: Update created_date_raw (rare but possible if list data corrects) ─
  console.log("\n── Test 4: Update created_date_raw to a corrected value ──");
  await upsertRow("24/02/2026", null);
  const t4 = await getRow();
  check("created_date_raw updated to 24/02/2026",  t4?.created_date_raw  === "24/02/2026", `got: "${t4?.created_date_raw}"`);
  check("last_exam_date_raw still kept by COALESCE", t4?.last_exam_date_raw === "01/03/2026", `got: "${t4?.last_exam_date_raw}"`);

  // ── Cleanup ──────────────────────────────────────────────────────────────────
  console.log("\n── Cleanup ─────────────────────────────────────────");
  await deleteRow();
  const postClean = await getRow();
  check("BN260225002 deleted after test", postClean === null, postClean ? "still exists!" : "ok");

  await closePool();

  console.log(`\n${"═".repeat(50)}`);
  console.log(failCount === 0 ? "ALL PASS" : `${failCount} FAILED`);
  console.log("═".repeat(50) + "\n");

  if (failCount > 0) process.exit(1);
}

run().catch(async (err) => {
  console.error("[db-refresh-test] fatal:", err);
  // Always attempt cleanup on fatal error
  await deleteRow().catch(() => undefined);
  await closePool().catch(() => undefined);
  process.exit(1);
});
