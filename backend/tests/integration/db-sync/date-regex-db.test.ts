/**
 * F6 — SQL date regex must accept non-zero-padded DD/MM/YYYY (e.g. "5/3/2026").
 *
 * upsert-prescriptions.ts and the three workflow handlers parse Vietnamese dates
 * inline with Postgres regex `^\d{2}/\d{2}/\d{4}$`. parseViDate (TS) accepts
 * \d{1,2}/\d{1,2}/\d{4}. If vietmis ever returns "5/3/2026" (single-digit day or
 * month), the SQL silently sets next_exam_date_at = NULL while
 * next_exam_date_raw is preserved — invisible drift between layers.
 *
 * Run: npx vitest run --project=integration tests/integration/db-sync/date-regex-db.test.ts
 */

import { describe, test, expect, afterAll, beforeEach } from "vitest";
import { query, closePool } from "../../setup/helpers";
import {
  upsertClientFromProfile,
  upsertVietmisPatient,
} from "../../../src/services/db-sync/upsert-patients";
import { upsertVietmisPrescription } from "../../../src/services/db-sync/upsert-prescriptions";
import type {
  CrawlerPatientProfile,
  CrawlerPrescriptionListRow,
  CrawlerPrescriptionDetail,
} from "../../../src/shared/schema";

const PATIENT_CODE = "BN991006001";
const PRESC_CODE   = "DT991006001";

const PROFILE: CrawlerPatientProfile = {
  patientCode:     PATIENT_CODE,
  name:            "F6 Test Patient",
  ageBirthRaw:     "1990 (35T)",
  genderRaw:       "Nam",
  phoneRaw:        "0900000000",
  phoneNormalized: "+84900000000",
  address:         "",
  job:             "",
  notes:           "",
  imageUrl:        "",
  attachedFiles:   [],
  exams:           [],
  qualityIssues:   [],
  createdDateRaw:  "",
  lastExamDateRaw: "",
};

function listRow(overrides: Partial<CrawlerPrescriptionListRow> = {}): CrawlerPrescriptionListRow {
  return {
    rowId:            "1",
    prescriptionCode: PRESC_CODE,
    patient: {
      name:        PROFILE.name,
      patientCode: PATIENT_CODE,
      genderRaw:   "Nam",
      ageRaw:      "35",
    },
    diagnosis:      "Test",
    revisitDateRaw: "01/04/2026",
    doctorName:     "BS Test",
    createdDateRaw: "15/03/2026 09:30",
    createdAt:      null,
    ...overrides,
  };
}

const DETAIL: CrawlerPrescriptionDetail = {
  prescriptionCode: PRESC_CODE,
  reasonForVisit:   "",
  diagnosis:        "Test",
  medicines:        [],
};

async function cleanup(): Promise<void> {
  await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code = $1", [PRESC_CODE]);
  await query("DELETE FROM vietmis_prescriptions WHERE prescription_code = $1", [PRESC_CODE]);
  const vp = await query<{ client_id: string | null }>(
    "SELECT client_id FROM vietmis_patients WHERE patient_code = $1",
    [PATIENT_CODE],
  );
  const cid = vp.rows[0]?.client_id ?? null;
  await query("DELETE FROM vietmis_patients WHERE patient_code = $1", [PATIENT_CODE]);
  if (cid) await query("DELETE FROM clients WHERE id = $1", [cid]);
}

afterAll(async () => {
  await cleanup();
  await closePool();
});

describe("upsertVietmisPrescription — single-digit date parsing (F6)", () => {
  beforeEach(async () => {
    await cleanup();
    const clientId = await upsertClientFromProfile(PROFILE);
    await upsertVietmisPatient(PROFILE, clientId);
  });

  test("next_exam_date_at parsed from single-digit day '5/4/2026'", async () => {
    await upsertVietmisPrescription(
      listRow({ revisitDateRaw: "5/4/2026" }),
      DETAIL,
    );

    const row = await query<{ next_exam_date_at: Date | null; next_exam_date_raw: string | null }>(
      "SELECT next_exam_date_at, next_exam_date_raw FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE],
    );

    expect(row.rows[0]?.next_exam_date_raw).toBe("5/4/2026");
    expect(row.rows[0]?.next_exam_date_at).toBeInstanceOf(Date);
    expect((row.rows[0]?.next_exam_date_at as Date).toISOString()).toMatch(/^2026-04-05/);
  });

  test("next_exam_date_at parsed from single-digit month '15/3/2026'", async () => {
    await upsertVietmisPrescription(
      listRow({ revisitDateRaw: "15/3/2026" }),
      DETAIL,
    );

    const row = await query<{ next_exam_date_at: Date | null }>(
      "SELECT next_exam_date_at FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE],
    );

    expect(row.rows[0]?.next_exam_date_at).toBeInstanceOf(Date);
    expect((row.rows[0]?.next_exam_date_at as Date).toISOString()).toMatch(/^2026-03-15/);
  });

  test("next_exam_date_at parsed from both-single '5/3/2026'", async () => {
    await upsertVietmisPrescription(
      listRow({ revisitDateRaw: "5/3/2026" }),
      DETAIL,
    );

    const row = await query<{ next_exam_date_at: Date | null }>(
      "SELECT next_exam_date_at FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE],
    );

    expect(row.rows[0]?.next_exam_date_at).toBeInstanceOf(Date);
    expect((row.rows[0]?.next_exam_date_at as Date).toISOString()).toMatch(/^2026-03-05/);
  });

  test("created_at parsed from single-digit '5/3/2026 09:30'", async () => {
    await upsertVietmisPrescription(
      listRow({ createdDateRaw: "5/3/2026 09:30" }),
      DETAIL,
    );

    const row = await query<{ created_at: Date | null; created_date_raw: string | null }>(
      "SELECT created_at, created_date_raw FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE],
    );

    expect(row.rows[0]?.created_date_raw).toBe("5/3/2026 09:30");
    expect(row.rows[0]?.created_at).toBeInstanceOf(Date);
    expect((row.rows[0]?.created_at as Date).toISOString()).toMatch(/^2026-03-05/);
  });

  test("zero-padded format still works (regression guard)", async () => {
    await upsertVietmisPrescription(
      listRow({ revisitDateRaw: "01/04/2026", createdDateRaw: "15/03/2026 09:30" }),
      DETAIL,
    );

    const row = await query<{ next_exam_date_at: Date | null; created_at: Date | null }>(
      "SELECT next_exam_date_at, created_at FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE],
    );

    expect(row.rows[0]?.next_exam_date_at).toBeInstanceOf(Date);
    expect(row.rows[0]?.created_at).toBeInstanceOf(Date);
  });

  test("malformed date 'abc' still produces NULL (regression: no false positives)", async () => {
    await upsertVietmisPrescription(
      listRow({ revisitDateRaw: "abc", createdDateRaw: "15/03/2026 09:30" }),
      DETAIL,
    );

    const row = await query<{ next_exam_date_at: Date | null; next_exam_date_raw: string | null }>(
      "SELECT next_exam_date_at, next_exam_date_raw FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE],
    );

    expect(row.rows[0]?.next_exam_date_raw).toBe("abc");
    expect(row.rows[0]?.next_exam_date_at).toBeNull();
  });
});
