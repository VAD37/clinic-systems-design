/**
 * run-maintenance-test.ts — Unit tests for daily-maintenance query functions.
 *
 * Tests query functions that detect DB inconsistencies. No browser, no live crawl.
 * Seeds clinic_test DB with controlled gaps, asserts each query detects them.
 *
 * Requires: clinic_test DB initialized (npm run db:init:test).
 * Run:      npm run test:maintenance
 *           (sets DB_NAME=clinic_test via cross-env)
 *
 * Seed codes: BN990103... / DT990103... — never clashes with real vietmis data.
 */

import { v7 as uuidv7 }                 from "uuid";
import { query }                        from "../../../db/client";
import {
  queryBrokenClientLinks,
  queryStaleDatesOrDiagnosis,
  queryMissingPrescriptionDetail,
  queryMissingFileUploads,
} from "../daily-maintenance";

// ── Safety guard ──────────────────────────────────────────────────────────────

if (process.env["DB_NAME"] !== "clinic_test") {
  console.error("ABORT: DB_NAME is not 'clinic_test'. Run via: npm run test:maintenance");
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

function checkIncludes(label: string, actual: string[], expectedItem: string): void {
  const ok = actual.includes(expectedItem);
  if (ok) {
    console.log(`  PASS ✓  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL ✗  ${label}`);
    console.log(`          expected array to include: ${expectedItem}`);
    console.log(`          actual: ${JSON.stringify(actual)}`);
    failed++;
  }
}

function checkNotIncludes(label: string, actual: string[], unexpectedItem: string): void {
  const ok = !actual.includes(unexpectedItem);
  if (ok) {
    console.log(`  PASS ✓  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL ✗  ${label}`);
    console.log(`          expected array NOT to include: ${unexpectedItem}`);
    console.log(`          actual: ${JSON.stringify(actual)}`);
    failed++;
  }
}

// ── Seed constants ────────────────────────────────────────────────────────────

const PATIENT_BROKEN_LINK  = "BN990103001";  // vietmis_patients with client_id IS NULL
const PATIENT_STALE_DATES  = "BN990103002";  // clients with last_examination_date IS NULL
const PATIENT_MISSING_DIAG = "BN990103003";  // clients with last_diagnosis IS NULL
const PATIENT_HEALTHY      = "BN990103004";  // all fields populated — no false positives
const PATIENT_FILES        = "BN990103005";  // vietmis_patient_files with minio_key IS NULL
const PRESC_MISSING_DIAG   = "DT990103001";  // vietmis_prescriptions with diagnosis IS NULL
const PRESC_HEALTHY        = "DT990103002";  // vietmis_prescriptions with diagnosis populated

// ── Cleanup helper ────────────────────────────────────────────────────────────

async function cleanup(): Promise<void> {
  const patientCodes = [
    PATIENT_BROKEN_LINK,
    PATIENT_STALE_DATES,
    PATIENT_MISSING_DIAG,
    PATIENT_HEALTHY,
    PATIENT_FILES,
  ];

  await query("DELETE FROM vietmis_patient_files WHERE patient_code = ANY($1::text[])", [patientCodes]);
  await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code IN ($1,$2)", [PRESC_MISSING_DIAG, PRESC_HEALTHY]);
  await query("DELETE FROM vietmis_prescriptions WHERE prescription_code IN ($1,$2)", [PRESC_MISSING_DIAG, PRESC_HEALTHY]);
  await query("DELETE FROM vietmis_patients WHERE patient_code = ANY($1::text[])", [patientCodes]);

  // clients cleanup — patient_code nullable, use it directly
  await query("DELETE FROM clients WHERE patient_code = ANY($1::text[])", [patientCodes]);
}

// ── Seed helpers ──────────────────────────────────────────────────────────────

/** Insert a minimal clients row. Returns the UUID. */
async function seedClient(
  patientCode: string,
  opts: { lastExaminationDate?: string | null; lastDiagnosis?: string | null } = {},
): Promise<string> {
  const id = uuidv7();
  const res = await query<{ id: string }>(
    `INSERT INTO clients (id, patient_code, last_examination_date, last_diagnosis)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (patient_code) DO UPDATE
       SET last_examination_date = EXCLUDED.last_examination_date,
           last_diagnosis        = EXCLUDED.last_diagnosis
     RETURNING id`,
    [
      id,
      patientCode,
      "lastExaminationDate" in opts ? opts.lastExaminationDate : "2026-03-15",
      "lastDiagnosis"       in opts ? opts.lastDiagnosis       : "Test diagnosis",
    ],
  );
  return res.rows[0]!.id;
}

/** Insert a vietmis_patients row, optionally with client_id. */
async function seedVietmisPatient(patientCode: string, clientId: string | null): Promise<void> {
  await query(
    `INSERT INTO vietmis_patients (patient_code, full_name, client_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (patient_code) DO UPDATE SET client_id = EXCLUDED.client_id`,
    [patientCode, "Test Patient", clientId],
  );
}

/** Insert a minimal vietmis_prescriptions row. */
async function seedPrescription(
  prescCode: string,
  patientCode: string,
  diagnosis: string | null,
): Promise<void> {
  await query(
    `INSERT INTO vietmis_prescriptions (prescription_code, patient_code, diagnosis)
     VALUES ($1, $2, $3)
     ON CONFLICT (prescription_code) DO UPDATE SET diagnosis = EXCLUDED.diagnosis`,
    [prescCode, patientCode, diagnosis],
  );
}

/** Insert a vietmis_patient_files row with optional minio_key. */
async function seedPatientFile(patientCode: string, minioKey: string | null): Promise<void> {
  await query(
    `INSERT INTO vietmis_patient_files
       (patient_code, file_date_raw, title, source_url, minio_key, upload_status)
     VALUES ($1, '01/01/2026', 'Test File', 'http://example.com/file.pdf', $2, $3)
     ON CONFLICT (patient_code, title, file_date_raw) DO UPDATE
       SET minio_key = EXCLUDED.minio_key, upload_status = EXCLUDED.upload_status`,
    [patientCode, minioKey, minioKey ? "uploaded" : "pending"],
  );
}

// ── Main test suite ───────────────────────────────────────────────────────────

async function main(): Promise<void> {
  await cleanup();

  // ── Seed test data ────────────────────────────────────────────────────────

  // Check 1: broken client link — vietmis_patients row with client_id IS NULL
  await seedVietmisPatient(PATIENT_BROKEN_LINK, null);

  // Check 2: stale exam date — clients row with last_examination_date IS NULL + prescription
  const clientStaleDates = await seedClient(PATIENT_STALE_DATES, { lastExaminationDate: null });
  await seedVietmisPatient(PATIENT_STALE_DATES, clientStaleDates);
  await seedPrescription("DT990103003", PATIENT_STALE_DATES, "Some diagnosis");

  // Check 3: missing diagnosis — clients row with last_diagnosis IS NULL + prescription
  const clientMissingDiag = await seedClient(PATIENT_MISSING_DIAG, { lastDiagnosis: null });
  await seedVietmisPatient(PATIENT_MISSING_DIAG, clientMissingDiag);
  await seedPrescription("DT990103004", PATIENT_MISSING_DIAG, "Some diagnosis");

  // Healthy patient — all fields populated, should NOT appear in any query
  const clientHealthy = await seedClient(PATIENT_HEALTHY);
  await seedVietmisPatient(PATIENT_HEALTHY, clientHealthy);
  await seedPrescription("DT990103005", PATIENT_HEALTHY, "Healthy diagnosis");
  await seedPatientFile(PATIENT_HEALTHY, "patients/BN990103004/file.pdf");

  // Check 4: missing prescription detail — vietmis_prescriptions with diagnosis IS NULL
  await seedPrescription(PRESC_MISSING_DIAG, PATIENT_HEALTHY, null);
  await seedPrescription(PRESC_HEALTHY,      PATIENT_HEALTHY, "Has diagnosis");

  // Check 5: missing file upload — vietmis_patient_files with minio_key IS NULL
  await seedPatientFile(PATIENT_FILES, null);

  // ── Run queries and assert ────────────────────────────────────────────────

  console.log("\nqueryBrokenClientLinks");
  const brokenLinks = await queryBrokenClientLinks();
  checkIncludes("detects patient with client_id IS NULL",    brokenLinks, PATIENT_BROKEN_LINK);
  checkNotIncludes("does not include healthy patient",       brokenLinks, PATIENT_HEALTHY);

  console.log("\nqueryStaleDatesOrDiagnosis");
  const staleDates = await queryStaleDatesOrDiagnosis();
  checkIncludes("detects patient with stale exam date",     staleDates, PATIENT_STALE_DATES);
  checkIncludes("detects patient with missing diagnosis",   staleDates, PATIENT_MISSING_DIAG);
  checkNotIncludes("does not include healthy patient",      staleDates, PATIENT_HEALTHY);

  console.log("\nqueryMissingPrescriptionDetail");
  const missingPresc = await queryMissingPrescriptionDetail();
  checkIncludes("detects prescription with diagnosis IS NULL",  missingPresc, PRESC_MISSING_DIAG);
  checkNotIncludes("does not include healthy prescription",     missingPresc, PRESC_HEALTHY);

  console.log("\nqueryMissingFileUploads");
  const missingFiles = await queryMissingFileUploads();
  checkIncludes("detects patient with minio_key IS NULL",   missingFiles, PATIENT_FILES);
  checkNotIncludes("does not include healthy patient",      missingFiles, PATIENT_HEALTHY);

  console.log("\nno false positives — combined check");
  check("broken links excludes stale-dates patient",       brokenLinks.includes(PATIENT_STALE_DATES),  false);
  check("broken links excludes missing-diagnosis patient", brokenLinks.includes(PATIENT_MISSING_DIAG), false);

  await cleanup();
}

main()
  .catch((err) => {
    console.error(err);
    failed++;
  })
  .finally(() => {
    if (failed > 0) {
      console.error(`\nFAIL: ${failed} maintenance test(s) failed`);
      process.exit(1);
    }
    console.log(`\nPASS: ${passed} maintenance test(s) passed`);
    process.exit(0);
  });
