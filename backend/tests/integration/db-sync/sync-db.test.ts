/**
 * Sync integration test — Tests syncClientsFromVietmis().
 * Seeds BN990101001 / DT990101001 with known data, syncs, verifies client created.
 */

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { query, closePool } from "../../setup/helpers";
import {
  syncClientsFromVietmis,
  refreshAllClientExamDates,
} from "../../../src/services/db-sync/clients";

// Seed constants
const PATIENT_CODE = "BN990101001";
const PRESC_CODE = "DT990101001";
const PRESC_CODE_LATEST = "DT990101002";
const PHONE_RAW = "0900000000";
const PHONE_EXPECTED = "+84900000000";
const FULL_NAME = "TEST";

const prescCreatedAt = new Date("2026-03-12T09:30:00.000Z");
const nextExamDate   = new Date("2026-03-18T09:30:00.000Z");

async function seedData(): Promise<void> {
  await query(
    `INSERT INTO vietmis_patients
       (patient_code, full_name, age_birth_raw, gender_raw, phone_raw, phone_normalized)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (patient_code) DO UPDATE SET
       full_name = EXCLUDED.full_name, age_birth_raw = EXCLUDED.age_birth_raw,
       gender_raw = EXCLUDED.gender_raw, phone_raw = EXCLUDED.phone_raw,
       phone_normalized = EXCLUDED.phone_normalized, client_id = NULL`,
    [PATIENT_CODE, FULL_NAME, "1990 (35T)", "Nam", PHONE_RAW, PHONE_EXPECTED],
  );
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, created_at, next_exam_date_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (prescription_code) DO UPDATE SET
       created_at = EXCLUDED.created_at, next_exam_date_at = EXCLUDED.next_exam_date_at`,
    [PRESC_CODE, PATIENT_CODE, prescCreatedAt, nextExamDate],
  );
}

async function cleanup(): Promise<void> {
  await query("DELETE FROM vietmis_prescriptions WHERE prescription_code IN ($1,$2)", [PRESC_CODE, PRESC_CODE_LATEST]);
  const res = await query<{ client_id: string | null }>(
    "SELECT client_id FROM vietmis_patients WHERE patient_code = $1",
    [PATIENT_CODE],
  );
  const clientId = res.rows[0]?.client_id ?? null;
  await query("DELETE FROM vietmis_patients WHERE patient_code = $1", [PATIENT_CODE]);
  if (clientId) {
    await query("DELETE FROM clients WHERE id = $1", [clientId]);
  }
}

afterAll(async () => {
  await cleanup();
  await closePool();
});

describe("syncClientsFromVietmis", () => {
  beforeAll(async () => {
    await cleanup();
    await seedData();
  });

  test("first sync — synced >= 1", async () => {
    const summary = await syncClientsFromVietmis();
    // There may be pool-closed errors for other patients in a shared test DB,
    // but our seeded patient must have synced.
    expect(summary.synced).toBeGreaterThanOrEqual(1);
  }, 60_000);

  test("client created with correct fields", async () => {
    const res = await query<{
      full_name: string;
      phone_normalized: string;
      last_examination_date: Date | null;
      next_examination_date: Date | null;
      last_diagnosis: string | null;
    }>(
      `SELECT c.full_name, c.phone_normalized,
              c.last_examination_date, c.next_examination_date, c.last_diagnosis
       FROM clients c
       JOIN vietmis_patients vp ON vp.client_id = c.id
       WHERE vp.patient_code = $1`,
      [PATIENT_CODE],
    );

    expect(res.rows.length).toBe(1);

    const client = res.rows[0];
    expect(client.full_name).toBe(FULL_NAME);
    expect(client.phone_normalized).toBe(PHONE_EXPECTED);
    // Exam dates are derived from vietmis_prescriptions by refreshClientExamDatesByPatientCode
    expect(client.last_examination_date).toBeInstanceOf(Date);
    expect(client.next_examination_date).toBeInstanceOf(Date);
  });

  test("second sync is idempotent — still exactly 1 client", async () => {
    await syncClientsFromVietmis();

    const res = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM clients c
       JOIN vietmis_patients vp ON vp.client_id = c.id
       WHERE vp.patient_code = $1`,
      [PATIENT_CODE],
    );

    expect(res.rows[0].cnt).toBe("1");
  }, 60_000);

  test("refreshAllClientExamDates recalculates last/next exam dates from latest prescription", async () => {
    await query(
      `INSERT INTO vietmis_prescriptions
         (prescription_code, patient_code, created_date_raw, created_at, next_exam_date_at)
       VALUES ($1, $2, $3, NULL, $4)
       ON CONFLICT (prescription_code) DO UPDATE
         SET created_date_raw = EXCLUDED.created_date_raw,
             created_at = EXCLUDED.created_at,
             next_exam_date_at = EXCLUDED.next_exam_date_at`,
      [
        PRESC_CODE_LATEST,
        PATIENT_CODE,
        "28/03/2026 16:45",
        new Date(Date.now() + 9 * 24 * 3600 * 1000),
      ],
    );

    await query(
      `UPDATE clients
          SET last_examination_date = NULL,
              next_examination_date = NULL
        WHERE patient_code = $1`,
      [PATIENT_CODE],
    );

    const summary = await refreshAllClientExamDates();
    expect(summary.recalculated).toBeGreaterThanOrEqual(1);

    const res = await query<{
      last_examination_date: Date | null;
      next_examination_date: Date | null;
    }>(
      `SELECT last_examination_date, next_examination_date
         FROM clients
        WHERE patient_code = $1`,
      [PATIENT_CODE],
    );

    expect(res.rows[0]?.last_examination_date).toBeInstanceOf(Date);
    expect((res.rows[0]?.last_examination_date as Date).toISOString()).toMatch(/^2026-03-28/);
    expect(res.rows[0]?.next_examination_date).toBeInstanceOf(Date);
  });
});
