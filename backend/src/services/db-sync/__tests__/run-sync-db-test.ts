/**
 * run-sync-db-test.ts — Integration test for syncClientsFromVietmis().
 *
 * Requires: clinic_test DB initialized (npm run db:init:test).
 * Run:      npm run test:sync:db
 *           (sets DB_NAME=clinic_test via cross-env)
 *
 * Seed codes: BN990101001 / DT990101001 — never clash with real vietmis data.
 * Cleanup: deletes all seed rows after test completes.
 */

import { query } from "../../../db/client";
import { syncClientsFromVietmis } from "../clients";

// ── Safety guard ──────────────────────────────────────────────────────────────

if (process.env["DB_NAME"] !== "clinic_test") {
  console.error(
    "ABORT: DB_NAME is not 'clinic_test'. Run via: npm run test:sync:db",
  );
  process.exit(1);
}

// ── Test helpers ──────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  PASS ✓  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL ✗  ${label}`);
    console.log(`          expected: ${JSON.stringify(expected)}`);
    console.log(`          actual:   ${JSON.stringify(actual)}`);
    failed++;
  }
}

function checkApprox(label: string, actual: unknown, condition: (v: unknown) => boolean): void {
  const ok = condition(actual);
  if (ok) {
    console.log(`  PASS ✓  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL ✗  ${label} — actual: ${JSON.stringify(actual)}`);
    failed++;
  }
}

// ── Seed constants ────────────────────────────────────────────────────────────

const PATIENT_CODE    = "BN990101001";
const PRESC_CODE      = "DT990101001";
const PHONE_RAW       = "0900000000";
const PHONE_EXPECTED  = "+84900000000";
const FULL_NAME       = "TEST";

const nowSec  = Math.floor(Date.now() / 1000);
const prescCreatedAt = nowSec - 3 * 24 * 3600;  // 3 days ago
const nextExamDate   = nowSec + 5 * 24 * 3600;  // 5 days from now

// ── Seed + cleanup ────────────────────────────────────────────────────────────

async function seedData(): Promise<void> {
  // Insert vietmis_patient (no client_id yet — sync will create it)
  await query(
    `INSERT INTO vietmis_patients
       (patient_code, full_name, age_birth_raw, gender_raw, phone_raw, phone_normalized)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (patient_code) DO UPDATE SET
       full_name        = EXCLUDED.full_name,
       age_birth_raw    = EXCLUDED.age_birth_raw,
       gender_raw       = EXCLUDED.gender_raw,
       phone_raw        = EXCLUDED.phone_raw,
       phone_normalized = EXCLUDED.phone_normalized,
       client_id        = NULL`,
    [PATIENT_CODE, FULL_NAME, "1990 (35T)", "Nam", PHONE_RAW, PHONE_EXPECTED],
  );

  // Insert a prescription
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, created_at_unix, next_exam_date)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (prescription_code) DO UPDATE SET
       created_at_unix = EXCLUDED.created_at_unix,
       next_exam_date  = EXCLUDED.next_exam_date`,
    [PRESC_CODE, PATIENT_CODE, prescCreatedAt, nextExamDate],
  );
}

async function cleanup(): Promise<void> {
  // Delete in FK-safe order
  await query(
    "DELETE FROM vietmis_prescriptions WHERE prescription_code = $1",
    [PRESC_CODE],
  );
  // Get client_id before deleting vietmis_patient
  const res = await query<{ client_id: string | null }>(
    "SELECT client_id FROM vietmis_patients WHERE patient_code = $1",
    [PATIENT_CODE],
  );
  const clientId = res.rows[0]?.client_id ?? null;

  await query(
    "DELETE FROM vietmis_patients WHERE patient_code = $1",
    [PATIENT_CODE],
  );
  if (clientId) {
    await query("DELETE FROM clients WHERE id = $1", [clientId]);
  }
}

// ── Test ──────────────────────────────────────────────────────────────────────

async function run(): Promise<void> {
  console.log(`\nSync integration test (DB: ${process.env["DB_NAME"]})`);
  console.log("─".repeat(50));

  await cleanup(); // clear any stale data from a previous failed run
  await seedData();
  console.log(`\nSeeded: ${PATIENT_CODE} / ${PRESC_CODE}`);

  // ── First sync ────────────────────────────────────────────────────────────

  console.log("\nFirst sync");

  const summary1 = await syncClientsFromVietmis();
  checkApprox(
    "summary.synced >= 1",
    summary1.synced,
    (v) => typeof v === "number" && (v as number) >= 1,
  );
  check("summary.failed === 0", summary1.failed, 0);

  // Verify the client was created
  const clientRes = await query<{
    id: string;
    full_name: string;
    phone_normalized: string;
    gender: string;
    birth_year: number;
    latest_prescription_code: string;
    next_appointment: string | null;
  }>(
    `SELECT c.id, c.full_name, c.phone_normalized, c.gender, c.birth_year,
            c.latest_prescription_code, c.next_appointment
       FROM clients c
       JOIN vietmis_patients vp ON vp.client_id = c.id
      WHERE vp.patient_code = $1`,
    [PATIENT_CODE],
  );

  check("exactly 1 client created",  clientRes.rows.length, 1);

  const client = clientRes.rows[0];
  if (client) {
    check("full_name",               client.full_name,                FULL_NAME);
    check("phone_normalized",        client.phone_normalized,         PHONE_EXPECTED);
    check("gender",                  client.gender,                   "male");
    check("birth_year",              client.birth_year,               1990);
    check("latest_prescription",     client.latest_prescription_code, PRESC_CODE);
    checkApprox(
      "next_appointment within 8 days from now",
      client.next_appointment,
      (v) => {
        if (!v) return false;
        const apptMs  = new Date(v as string).getTime();
        const nowMs   = Date.now();
        const diffDays = (apptMs - nowMs) / (1000 * 3600 * 24);
        return diffDays > 0 && diffDays < 8;
      },
    );
  }

  // ── Idempotency: second sync ───────────────────────────────────────────────

  console.log("\nSecond sync (idempotency check)");

  await syncClientsFromVietmis();

  const clientRes2 = await query<{ count: string }>(
    `SELECT COUNT(*) AS count
       FROM clients c
       JOIN vietmis_patients vp ON vp.client_id = c.id
      WHERE vp.patient_code = $1`,
    [PATIENT_CODE],
  );
  check("still exactly 1 client after 2nd sync", clientRes2.rows[0]?.count, "1");

  // ── Cleanup ───────────────────────────────────────────────────────────────

  await cleanup();
  console.log("\nSeed data cleaned up.");

  // ── Summary ───────────────────────────────────────────────────────────────

  console.log(`\n${"─".repeat(50)}`);
  console.log(`Results: ${passed} passed, ${failed} failed`);

  if (failed > 0) {
    console.error(`\n${failed} test(s) FAILED`);
    process.exit(1);
  } else {
    console.log("\nAll tests passed ✓");
  }
}

run().catch((err) => {
  console.error("Unexpected error:", err);
  process.exit(1);
});
