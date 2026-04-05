/**
 * patient-freshness-db.test.ts — Integration test for getPatientFreshnessSnapshot.
 *
 * Migrated from src/services/db-sync/__tests__/run-patient-freshness-db-test.ts.
 */

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { seedTestData, cleanTestData, query, closePool } from "../../setup/helpers";
import { PRESCRIPTIONS, VIETMIS_PATIENTS } from "../../../src/db/seed/data";
import { getPatientFreshnessSnapshot } from "../../../src/services/db-sync/upsert-patients";

const TEMP_PATIENT_CODE = "BN990199999";
const SEEDED_P01 = VIETMIS_PATIENTS.find((row) => row.patient_code === "BN990101001");
const SEEDED_P01_LATEST_PRESCRIPTION = PRESCRIPTIONS
  .filter((row) => row.patient_code === "BN990101001")
  .sort((left, right) => (right.created_at?.getTime() ?? 0) - (left.created_at?.getTime() ?? 0))[0];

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

describe("getPatientFreshnessSnapshot", () => {
  beforeAll(async () => {
    await cleanTestData();
    await seedTestData();
    await insertExamFallbackPatient();
  });

  afterAll(async () => {
    await cleanupTempPatient();
    await cleanTestData();
    await closePool();
  });

  describe("latest prescription diagnosis path", () => {
    test("P01 snapshot exists", async () => {
      const p01 = await getPatientFreshnessSnapshot("BN990101001");
      expect(p01).not.toBeNull();
    });

    test("P01 lastExamDateRaw matches seed", async () => {
      const p01 = await getPatientFreshnessSnapshot("BN990101001");
      expect(p01?.lastExamDateRaw).toBe(SEEDED_P01?.last_exam_date_raw ?? null);
    });

    test("P01 latest prescription diagnosis matches", async () => {
      const p01 = await getPatientFreshnessSnapshot("BN990101001");
      expect(p01?.lastDiagnosisRaw).toBe(SEEDED_P01_LATEST_PRESCRIPTION?.diagnosis ?? null);
    });
  });

  describe("no prescription diagnosis path", () => {
    test("P05 snapshot exists", async () => {
      const p05 = await getPatientFreshnessSnapshot("BN990101005");
      expect(p05).not.toBeNull();
    });

    test("P05 lastExamDateRaw is null", async () => {
      const p05 = await getPatientFreshnessSnapshot("BN990101005");
      expect(p05?.lastExamDateRaw).toBeNull();
    });

    test("P05 diagnosis is null without prescriptions or exams", async () => {
      const p05 = await getPatientFreshnessSnapshot("BN990101005");
      expect(p05?.lastDiagnosisRaw).toBeNull();
    });
  });

  describe("raw_data.exams fallback path", () => {
    test("fallback snapshot exists", async () => {
      const fallback = await getPatientFreshnessSnapshot(TEMP_PATIENT_CODE);
      expect(fallback).not.toBeNull();
    });

    test("fallback lastExamDateRaw from vietmis_patients", async () => {
      const fallback = await getPatientFreshnessSnapshot(TEMP_PATIENT_CODE);
      expect(fallback?.lastExamDateRaw).toBe("28/03/2026");
    });

    test("fallback diagnosis from newest exam row", async () => {
      const fallback = await getPatientFreshnessSnapshot(TEMP_PATIENT_CODE);
      expect(fallback?.lastDiagnosisRaw).toBe("Chẩn đoán fallback từ exam");
    });
  });

  describe("missing patient path", () => {
    test("missing patient returns null", async () => {
      const missing = await getPatientFreshnessSnapshot("BN990199998");
      expect(missing).toBeNull();
    });
  });
});
