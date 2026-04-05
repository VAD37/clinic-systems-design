/**
 * Integration tests for daily-maintenance query functions.
 *
 * Migrated from: src/services/scheduler/__tests__/run-maintenance-test.ts
 * Run: npx vitest run tests/integration/scheduler/maintenance.test.ts
 *
 * Seeds clinic_test DB with controlled gaps, asserts each query detects them.
 */

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { v7 as uuidv7 } from "uuid";
import { query, closePool } from "../../setup/helpers";
import {
  queryBrokenClientLinks,
  queryStaleDatesOrDiagnosis,
  queryMissingPrescriptionDetail,
  queryMissingFileUploads,
} from "../../../src/services/scheduler/daily-maintenance";

// ── Seed constants ────────────────────────────────────────────────────────────

const PATIENT_BROKEN_LINK  = "BN990103001";  // client_id IS NULL
const PATIENT_STALE_DATES  = "BN990103002";  // last_examination_date IS NULL
const PATIENT_MISSING_DIAG = "BN990103003";  // last_diagnosis IS NULL
const PATIENT_HEALTHY      = "BN990103004";  // all fields populated
const PATIENT_FILES        = "BN990103005";  // minio_key IS NULL
const PRESC_MISSING_DIAG   = "DT990103001";  // diagnosis IS NULL
const PRESC_HEALTHY        = "DT990103002";  // diagnosis populated

// ── Seed helpers ──────────────────────────────────────────────────────────────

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

async function seedVietmisPatient(patientCode: string, clientId: string | null): Promise<void> {
  await query(
    `INSERT INTO vietmis_patients (patient_code, full_name, client_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (patient_code) DO UPDATE SET client_id = EXCLUDED.client_id`,
    [patientCode, "Test Patient", clientId],
  );
}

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

// ── Cleanup ───────────────────────────────────────────────────────────────────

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
  // Also delete the helper prescriptions used for stale/diagnosis patients
  await query("DELETE FROM vietmis_prescriptions WHERE prescription_code IN ($1,$2,$3)", ["DT990103003", "DT990103004", "DT990103005"]);
  await query("DELETE FROM vietmis_patients WHERE patient_code = ANY($1::text[])", [patientCodes]);
  await query("DELETE FROM clients WHERE patient_code = ANY($1::text[])", [patientCodes]);
}

// ── Seed all test data ────────────────────────────────────────────────────────

async function seedAll(): Promise<void> {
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
  await seedPrescription(PRESC_HEALTHY, PATIENT_HEALTHY, "Has diagnosis");

  // Check 5: missing file upload — vietmis_patient_files with minio_key IS NULL
  await seedPatientFile(PATIENT_FILES, null);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("maintenance", () => {
  beforeAll(async () => {
    await cleanup();
    await seedAll();
  });

  afterAll(async () => {
    await cleanup();
    await closePool();
  });

  test("queryBrokenClientLinks — detects patient with client_id IS NULL", async () => {
    const brokenLinks = await queryBrokenClientLinks();
    expect(brokenLinks).toContain(PATIENT_BROKEN_LINK);
    expect(brokenLinks).not.toContain(PATIENT_HEALTHY);
  });

  test("queryStaleDatesOrDiagnosis — detects stale dates and missing diagnosis", async () => {
    const staleDates = await queryStaleDatesOrDiagnosis();
    expect(staleDates).toContain(PATIENT_STALE_DATES);
    expect(staleDates).toContain(PATIENT_MISSING_DIAG);
    expect(staleDates).not.toContain(PATIENT_HEALTHY);
  });

  test("queryMissingPrescriptionDetail — detects prescription with diagnosis IS NULL", async () => {
    const missingPresc = await queryMissingPrescriptionDetail();
    expect(missingPresc).toContain(PRESC_MISSING_DIAG);
    expect(missingPresc).not.toContain(PRESC_HEALTHY);
  });

  test("queryMissingFileUploads — detects patient with minio_key IS NULL", async () => {
    const missingFiles = await queryMissingFileUploads();
    expect(missingFiles).toContain(PATIENT_FILES);
    expect(missingFiles).not.toContain(PATIENT_HEALTHY);
  });

  test("no false positives — broken links excludes stale/missing patients", async () => {
    const brokenLinks = await queryBrokenClientLinks();
    expect(brokenLinks).not.toContain(PATIENT_STALE_DATES);
    expect(brokenLinks).not.toContain(PATIENT_MISSING_DIAG);
  });
});
