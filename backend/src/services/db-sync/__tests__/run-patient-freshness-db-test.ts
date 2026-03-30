/**
 * run-patient-freshness-db-test.ts — Integration test for getPatientFreshnessSnapshot.
 *
 * Uses clinic_test seed data plus one temporary patient row to verify:
 * - latest diagnosis comes from the newest prescription when available
 * - diagnosis falls back to raw_data.exams when no prescription exists
 * - missing patients return null
 */

import { query, closePool } from "../../../db/client";
import { truncateSeedData, insertSeedData } from "../../../db/seed/runner";
import { PRESCRIPTIONS, VIETMIS_PATIENTS } from "../../../db/seed/data";
import { getPatientFreshnessSnapshot } from "../upsert-patients";

if (process.env["DB_NAME"] !== "clinic_test") {
  console.error("ABORT: DB_NAME is not 'clinic_test'. Run via: npm run test:patient:freshness:db");
  process.exit(1);
}

const TEMP_PATIENT_CODE = "BN990199999";
const SEEDED_P01 = VIETMIS_PATIENTS.find((row) => row.patient_code === "BN990101001");
const SEEDED_P01_LATEST_PRESCRIPTION = PRESCRIPTIONS
  .filter((row) => row.patient_code === "BN990101001")
  .sort((left, right) => (right.created_at_unix ?? 0) - (left.created_at_unix ?? 0))[0];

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

async function insertExamFallbackPatient(): Promise<void> {
  await query(
    `INSERT INTO vietmis_patients
       (patient_code, client_id, full_name, age_birth_raw, gender_raw, gender,
        phone_raw, phone_normalized, address, job, notes,
        image_url, image_minio_key, image_url_vietmis,
        created_date_raw, last_exam_date_raw, first_synced_at, last_synced_at, raw_data)
     VALUES ($1, NULL, $2, NULL, 'Nam', 'male', NULL, NULL, NULL, NULL, NULL,
             NULL, NULL, NULL, $3, $4, NOW(), NOW(), $5)`,
    [
      TEMP_PATIENT_CODE,
      "Fallback Exam Patient",
      "01/03/2026",
      "28/03/2026",
      JSON.stringify({
        exams: [
          {
            date: "15/03/2026",
            prescriptionId: "",
            diagnosis: "Cũ hơn",
            note: "",
            revisitDate: "",
          },
          {
            date: "28/03/2026",
            prescriptionId: "",
            diagnosis: "Chẩn đoán fallback từ exam",
            note: "",
            revisitDate: "",
          },
        ],
      }),
    ],
  );
}

async function cleanupTempPatient(): Promise<void> {
  await query("DELETE FROM vietmis_patients WHERE patient_code = $1", [TEMP_PATIENT_CODE]);
}

async function main(): Promise<void> {
  console.log("\n── Seeding clinic_test for freshness snapshot test ───────────");
  await truncateSeedData();
  await insertSeedData();
  await insertExamFallbackPatient();

  console.log("\n── Latest prescription diagnosis path ───────────────────────");
  const p01 = await getPatientFreshnessSnapshot("BN990101001");
  check("P01 snapshot exists", p01 !== null, true);
  check("P01 lastExamDateRaw", p01?.lastExamDateRaw, SEEDED_P01?.last_exam_date_raw ?? null);
  check(
    "P01 latest prescription diagnosis",
    p01?.lastDiagnosisRaw,
    SEEDED_P01_LATEST_PRESCRIPTION?.diagnosis ?? null,
  );

  console.log("\n── No prescription diagnosis path ───────────────────────────");
  const p05 = await getPatientFreshnessSnapshot("BN990101005");
  check("P05 snapshot exists", p05 !== null, true);
  check("P05 lastExamDateRaw", p05?.lastExamDateRaw, null);
  check("P05 diagnosis is null without prescriptions or exams", p05?.lastDiagnosisRaw, null);

  console.log("\n── raw_data.exams fallback path ─────────────────────────────");
  const fallback = await getPatientFreshnessSnapshot(TEMP_PATIENT_CODE);
  check("fallback snapshot exists", fallback !== null, true);
  check("fallback lastExamDateRaw from vietmis_patients", fallback?.lastExamDateRaw, "28/03/2026");
  check("fallback diagnosis from newest exam row", fallback?.lastDiagnosisRaw, "Chẩn đoán fallback từ exam");

  console.log("\n── Missing patient path ─────────────────────────────────────");
  const missing = await getPatientFreshnessSnapshot("BN990199998");
  check("missing patient returns null", missing, null);

  await cleanupTempPatient();
  await truncateSeedData();

  console.log(`\nPASS/FAIL: ${passed} passed, ${failed} failed`);
  await closePool();
  if (failed > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  try {
    await cleanupTempPatient();
  } catch {}
  try {
    await truncateSeedData();
  } catch {}
  await closePool();
  process.exit(1);
});