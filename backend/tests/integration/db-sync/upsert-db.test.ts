/**
 * upsert-db.test.ts — Vitest integration tests for db-sync upsert functions.
 *
 * Migrated from src/services/db-sync/__tests__/run-upsert-db-test.ts.
 * Tests the full DB write pipeline using static typed seed data (no live crawl).
 *
 * Covers: upsertClientFromProfile, upsertVietmisPatient, upsertVietmisPrescription,
 *         upsertVietmisPrescriptionRow, upsertPrescriptionMedicines, upsertPatientFile.
 *
 * Seed codes: BN991002... / DT991002... — never clashes with real vietmis data.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { query, closePool } from "../../setup/helpers";
import {
  upsertClientFromProfile,
  upsertVietmisPatient,
  hasHealthyPatientClientLink,
  forcePatientClientLink,
  upsertPatientFile,
} from "../../../src/services/db-sync/upsert-patients";
import {
  upsertVietmisPrescription,
  upsertVietmisPrescriptionRow,
  upsertPrescriptionMedicines,
} from "../../../src/services/db-sync/upsert-prescriptions";
import type {
  CrawlerPatientProfile,
  CrawlerPrescriptionListRow,
  CrawlerPrescriptionDetail,
  CrawlerMedicineItem,
  VietmisPrescriptionInsert,
  VietmisPatientFileInsert,
} from "../../../src/shared/schema";

// ── Seed constants ────────────────────────────────────────────────────────────

const PATIENT_CODE   = "BN991002001";
const PRESC_CODE_1   = "DT991002001";
const PRESC_CODE_2   = "DT991002002";

// ── Static crawler-shaped seed data ──────────────────────────────────────────

const PROFILE_MALE: CrawlerPatientProfile = {
  patientCode:     PATIENT_CODE,
  name:            "NGUYEN VAN TEST",
  ageBirthRaw:     "1990 (35T)",
  genderRaw:       "Nam",
  phoneRaw:        "0900000000",
  phoneNormalized: "+84900000000",
  address:         "123 Test Street, Q5",
  job:             "Kỹ sư",
  notes:           "",
  imageUrl:        "",
  attachedFiles:   [],
  exams:           [],
  qualityIssues:   [],
  createdDateRaw:  "01/01/2026",
  lastExamDateRaw: "15/03/2026",
};

const LIST_ROW: CrawlerPrescriptionListRow = {
  rowId:            "9999",
  prescriptionCode: PRESC_CODE_1,
  patient: {
    name:        "NGUYEN VAN TEST",
    patientCode: PATIENT_CODE,
    genderRaw:   "Nam",
    ageRaw:      "35",
  },
  diagnosis:      "Đau cột sống thắt lưng",
  revisitDateRaw: "01/04/2026",
  doctorName:     "BS. Nguyen",
  createdDateRaw: "15/03/2026 09:30",
  createdAt:      null,
};

const DETAIL: CrawlerPrescriptionDetail = {
  prescriptionCode: PRESC_CODE_1,
  reasonForVisit:   "Đau lưng kéo dài 3 tuần",
  diagnosis:        "Thoái hóa đốt sống L4-L5",
  medicines:        [],
};

const MEDICINES: CrawlerMedicineItem[] = [
  { medicineIdRaw: "T001", medicineId: 1, name: "Paracetamol 500mg", quantity: 20, unit: "Viên", usage: "1 viên × 3 lần/ngày" },
  { medicineIdRaw: "T002", medicineId: 2, name: "Diclofenac 50mg",   quantity: 10, unit: "Viên", usage: "1 viên × 2 lần/ngày" },
];

// ── Cleanup helper (FK order) ─────────────────────────────────────────────────

async function cleanup(): Promise<void> {
  await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code IN ($1,$2)", [PRESC_CODE_1, PRESC_CODE_2]);
  await query("DELETE FROM vietmis_prescriptions WHERE prescription_code IN ($1,$2)", [PRESC_CODE_1, PRESC_CODE_2]);
  await query("DELETE FROM vietmis_patient_files WHERE patient_code = $1", [PATIENT_CODE]);

  const vpRes = await query<{ client_id: string | null }>(
    "SELECT client_id FROM vietmis_patients WHERE patient_code = $1",
    [PATIENT_CODE],
  );
  const clientId = vpRes.rows[0]?.client_id ?? null;
  await query("DELETE FROM vietmis_patients WHERE patient_code = $1", [PATIENT_CODE]);
  if (clientId) {
    await query("DELETE FROM clients WHERE id = $1", [clientId]);
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// TESTS
// ═════════════════════════════════════════════════════════════════════════════

afterAll(async () => {
  await cleanup();
  await closePool();
});

// ── 1–6: Client + patient upserts ──────────────────────────────────────────

describe("client + patient upserts", () => {
  beforeEach(async () => {
    await cleanup();
  });

  test("upsertClientFromProfile — creates client, idempotent", async () => {
    const clientId1 = await upsertClientFromProfile(PROFILE_MALE);

    const row = await query<{
      id: string;
      patient_code: string;
      full_name: string;
      phone_normalized: string;
    }>(
      "SELECT id, patient_code, full_name, phone_normalized FROM clients WHERE id = $1",
      [clientId1],
    );

    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]?.full_name).toBe(PROFILE_MALE.name);
    expect(row.rows[0]?.phone_normalized).toBe(PROFILE_MALE.phoneNormalized);
    expect(row.rows[0]?.patient_code).toBe(PATIENT_CODE);

    // Idempotency: second call returns same UUID
    const clientId2 = await upsertClientFromProfile(PROFILE_MALE);
    expect(clientId1).toBe(clientId2);

    const countRes = await query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM clients WHERE patient_code = $1",
      [PATIENT_CODE],
    );
    expect(countRes.rows[0]?.count).toBe("1");
  });

  test("upsertVietmisPatient — creates row, verifies all fields", async () => {
    const clientId = await upsertClientFromProfile(PROFILE_MALE);
    await upsertVietmisPatient(PROFILE_MALE, clientId);

    const row = await query<{
      patient_code:      string;
      client_id:         string;
      full_name:         string;
      age_birth_raw:     string;
      gender_raw:        string;
      gender:            string;
      phone_raw:         string;
      phone_normalized:  string;
      address:           string;
      created_date_raw:  string;
      last_exam_date_raw: string;
    }>(
      `SELECT patient_code, client_id, full_name, age_birth_raw, gender_raw, gender,
              phone_raw, phone_normalized, address, created_date_raw, last_exam_date_raw
         FROM vietmis_patients WHERE patient_code = $1`,
      [PATIENT_CODE],
    );

    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]?.client_id).toBe(clientId);
    expect(row.rows[0]?.full_name).toBe(PROFILE_MALE.name);
    expect(row.rows[0]?.age_birth_raw).toBe("1990 (35T)");
    expect(row.rows[0]?.gender_raw).toBe("Nam");
    expect(row.rows[0]?.gender).toBe("male");
    expect(row.rows[0]?.phone_raw).toBe("0900000000");
    expect(row.rows[0]?.phone_normalized).toBe("+84900000000");
    expect(row.rows[0]?.created_date_raw).toBe("01/01/2026");
    expect(row.rows[0]?.last_exam_date_raw).toBe("15/03/2026");
  });

  test("upsertVietmisPatient gender female — Nữ → female", async () => {
    const femaleProfile: CrawlerPatientProfile = {
      ...PROFILE_MALE,
      genderRaw: "Nữ",
      name:      "NGUYEN THI TEST",
    };

    const clientId = await upsertClientFromProfile(femaleProfile);
    await upsertVietmisPatient(femaleProfile, clientId);

    const row = await query<{ gender: string }>(
      "SELECT gender FROM vietmis_patients WHERE patient_code = $1",
      [PATIENT_CODE],
    );
    expect(row.rows[0]?.gender).toBe("female");
  });

  test("upsertVietmisPatient COALESCE client_id — never overwritten", async () => {
    const clientId = await upsertClientFromProfile(PROFILE_MALE);
    await upsertVietmisPatient(PROFILE_MALE, clientId);

    // Second upsert with a different (bogus) clientId should NOT overwrite
    await upsertVietmisPatient(PROFILE_MALE, "00000000-0000-0000-0000-000000000000");

    const row = await query<{ client_id: string }>(
      "SELECT client_id FROM vietmis_patients WHERE patient_code = $1",
      [PATIENT_CODE],
    );
    expect(row.rows[0]?.client_id).toBe(clientId);
  });

  test("upsertVietmisPatient COALESCE created_date_raw — preserved when new is empty", async () => {
    const clientId = await upsertClientFromProfile(PROFILE_MALE);
    await upsertVietmisPatient(PROFILE_MALE, clientId);

    const emptyDateProfile: CrawlerPatientProfile = {
      ...PROFILE_MALE,
      createdDateRaw: "",
      lastExamDateRaw: "",
    };
    await upsertVietmisPatient(emptyDateProfile, clientId);

    const row = await query<{ created_date_raw: string; last_exam_date_raw: string }>(
      "SELECT created_date_raw, last_exam_date_raw FROM vietmis_patients WHERE patient_code = $1",
      [PATIENT_CODE],
    );
    expect(row.rows[0]?.created_date_raw).toBe("01/01/2026");
    expect(row.rows[0]?.last_exam_date_raw).toBe("15/03/2026");
  });

  test("forcePatientClientLink repair — repairs broken UUID link", async () => {
    const clientId = await upsertClientFromProfile(PROFILE_MALE);
    await upsertVietmisPatient(PROFILE_MALE, clientId);

    // Create an inconsistent link
    const wrongClientId = "00000000-0000-7000-8000-000000000042";
    await query(
      `INSERT INTO clients (id, patient_code, full_name, phone_normalized, tags, agent_notes)
       VALUES ($1, NULL, 'ORPHAN TEST', NULL, '{}', NULL)
       ON CONFLICT (id) DO NOTHING`,
      [wrongClientId],
    );
    await query(
      `UPDATE vietmis_patients SET client_id = $1 WHERE patient_code = $2`,
      [wrongClientId, PATIENT_CODE],
    );

    const healthyBefore = await hasHealthyPatientClientLink(PATIENT_CODE);
    expect(healthyBefore).toBe(false);

    await forcePatientClientLink(PATIENT_CODE, clientId);

    const healthyAfter = await hasHealthyPatientClientLink(PATIENT_CODE);
    expect(healthyAfter).toBe(true);

    const linkRow = await query<{ client_id: string }>(
      "SELECT client_id FROM vietmis_patients WHERE patient_code = $1",
      [PATIENT_CODE],
    );
    expect(linkRow.rows[0]?.client_id).toBe(clientId);

    await query("DELETE FROM clients WHERE id = $1", [wrongClientId]);
  });
});

// ── 7–10: Prescription upserts (sequential, no cleanup between) ────────────

describe("prescription upserts", () => {
  beforeAll(async () => {
    await cleanup();
    // Seed the patient needed by prescription tests
    const clientId = await upsertClientFromProfile(PROFILE_MALE);
    await upsertVietmisPatient(PROFILE_MALE, clientId);
  });

  test("upsertVietmisPrescription — creates prescription, verifies fields, client dates", async () => {
    await upsertVietmisPrescription(LIST_ROW, DETAIL);

    const row = await query<{
      prescription_code:  string;
      patient_code:       string;
      reason_for_visit:   string;
      diagnosis:          string;
      next_exam_date_raw: string;
      next_exam_date_at:  Date | null;
      doctor_name:        string;
      created_at:         Date | null;
      vietmis_patient_id: number | null;
    }>(
      `SELECT prescription_code, patient_code, reason_for_visit, diagnosis,
              next_exam_date_raw, next_exam_date_at, doctor_name, created_at, vietmis_patient_id
         FROM vietmis_prescriptions WHERE prescription_code = $1`,
      [PRESC_CODE_1],
    );

    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]?.prescription_code).toBe(PRESC_CODE_1);
    expect(row.rows[0]?.patient_code).toBe(PATIENT_CODE);
    expect(row.rows[0]?.reason_for_visit).toBe(DETAIL.reasonForVisit);
    expect(row.rows[0]?.diagnosis).toBe(DETAIL.diagnosis);
    expect(row.rows[0]?.next_exam_date_raw).toBe("01/04/2026");
    expect(row.rows[0]?.doctor_name).toBe("BS. Nguyen");
    expect(parseInt(String(row.rows[0]?.vietmis_patient_id), 10)).toBeGreaterThan(0);

    // Verify client dates were updated
    const clientDates = await query<{
      last_examination_date: Date | null;
      next_examination_date: Date | null;
      last_diagnosis: string | null;
    }>(
      `SELECT last_examination_date, next_examination_date, last_diagnosis
         FROM clients WHERE patient_code = $1`,
      [PATIENT_CODE],
    );

    expect(clientDates.rows[0]?.last_examination_date).toBeInstanceOf(Date);
    expect((clientDates.rows[0]?.last_examination_date as Date).toISOString()).toMatch(/^2026-03-15/);
    expect(clientDates.rows[0]?.next_examination_date).toBeInstanceOf(Date);
    expect((clientDates.rows[0]?.next_examination_date as Date).toISOString()).toMatch(/^2026-04-01/);
    expect(clientDates.rows[0]?.last_diagnosis).toBe(DETAIL.diagnosis);
  });

  test("upsertVietmisPrescription date parsing — next_exam_date_at, created_at are Date", async () => {
    const row = await query<{
      next_exam_date_at: Date | null;
      created_at: Date | null;
    }>(
      "SELECT next_exam_date_at, created_at FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE_1],
    );

    expect(row.rows[0]?.next_exam_date_at).toBeInstanceOf(Date);
    expect(row.rows[0]?.created_at).toBeInstanceOf(Date);
  });

  test("upsertVietmisPrescription COALESCE — diagnosis preserved when null passed", async () => {
    const listRowNullDiag = {
      ...LIST_ROW,
      diagnosis: null as unknown as string,
    } satisfies CrawlerPrescriptionListRow;
    const detailNullDiag: CrawlerPrescriptionDetail = {
      ...DETAIL,
      diagnosis:      null as unknown as string,
      reasonForVisit: "Updated reason",
    };
    await upsertVietmisPrescription(listRowNullDiag, detailNullDiag);

    const row = await query<{ diagnosis: string; reason_for_visit: string }>(
      "SELECT diagnosis, reason_for_visit FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE_1],
    );
    expect(row.rows[0]?.diagnosis).toBe(DETAIL.diagnosis);
    expect(row.rows[0]?.reason_for_visit).toBe("Updated reason");
  });

  test("upsertVietmisPrescriptionRow light — preserves reason_for_visit", async () => {
    const lightRow: VietmisPrescriptionInsert = {
      prescription_code:  PRESC_CODE_1,
      patient_code:       PATIENT_CODE,
      row_id:             "9999",
      reason_for_visit:   null,
      diagnosis:          "Different diagnosis from activity feed",
      next_exam_date_raw: null,
      next_exam_date_at:  null,
      doctor_name:        "BS. Different",
      created_date_raw:   "15/03/2026 09:30",
      created_at:         null,
      raw_data:           null,
      first_synced_at:    new Date(),
      last_synced_at:     new Date(),
    };
    await upsertVietmisPrescriptionRow(lightRow);

    const row = await query<{ reason_for_visit: string; diagnosis: string; doctor_name: string }>(
      "SELECT reason_for_visit, diagnosis, doctor_name FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE_1],
    );
    expect(row.rows[0]?.reason_for_visit).toBe("Updated reason");
    expect(row.rows[0]?.diagnosis).toBe("Different diagnosis from activity feed");
    expect(row.rows[0]?.doctor_name).toBe("BS. Different");
  });

  test("upsertVietmisPrescription conflict — refreshes created_at and client last_examination_date", async () => {
    await query(
      `UPDATE vietmis_prescriptions
          SET created_date_raw = NULL,
              created_at = NULL
        WHERE prescription_code = $1`,
      [PRESC_CODE_1],
    );

    await query(
      `UPDATE clients
          SET last_examination_date = NULL
        WHERE patient_code = $1`,
      [PATIENT_CODE],
    );

    const newerListRow: CrawlerPrescriptionListRow = {
      ...LIST_ROW,
      createdDateRaw: "22/03/2026 11:45",
    };

    await upsertVietmisPrescription(newerListRow, DETAIL);

    const presc = await query<{
      created_date_raw: string | null;
      created_at: Date | null;
    }>(
      `SELECT created_date_raw, created_at
         FROM vietmis_prescriptions
        WHERE prescription_code = $1`,
      [PRESC_CODE_1],
    );

    expect(presc.rows[0]?.created_date_raw).toBe("22/03/2026 11:45");
    expect(presc.rows[0]?.created_at).toBeInstanceOf(Date);
    expect((presc.rows[0]?.created_at as Date).toISOString()).toMatch(/^2026-03-22/);

    const client = await query<{
      last_examination_date: Date | null;
    }>(
      `SELECT last_examination_date
         FROM clients
        WHERE patient_code = $1`,
      [PATIENT_CODE],
    );

    expect(client.rows[0]?.last_examination_date).toBeInstanceOf(Date);
    expect((client.rows[0]?.last_examination_date as Date).toISOString()).toMatch(/^2026-03-22/);
  });
});

// ── 11–13: Medicine upserts ────────────────────────────────────────────────

describe("medicine upserts", () => {
  test("upsertPrescriptionMedicines — inserts 2 medicines", async () => {
    await upsertPrescriptionMedicines(PRESC_CODE_1, MEDICINES);

    const rows = await query<{
      sort_order:      number;
      name:            string;
      quantity:        number;
      unit:            string;
      medicine_id_raw: string;
      medicine_id:     number;
      vietmis_prescription_id: number | null;
    }>(
      `SELECT sort_order, name, quantity, unit, medicine_id_raw, medicine_id, vietmis_prescription_id
         FROM vietmis_prescription_medicines
        WHERE prescription_code = $1
        ORDER BY sort_order`,
      [PRESC_CODE_1],
    );

    expect(rows.rows).toHaveLength(2);
    expect(rows.rows[0]?.name).toBe("Paracetamol 500mg");
    expect(rows.rows[0]?.quantity).toBe(20);
    expect(rows.rows[0]?.unit).toBe("Viên");
    expect(rows.rows[0]?.medicine_id_raw).toBe("T001");
    expect(rows.rows[0]?.medicine_id).toBe(1);
    expect(rows.rows[1]?.name).toBe("Diclofenac 50mg");
    expect(parseInt(String(rows.rows[0]?.vietmis_prescription_id), 10)).toBeGreaterThan(0);
  });

  test("upsertPrescriptionMedicines delete+reinsert — replaces list", async () => {
    const newMedicines: CrawlerMedicineItem[] = [
      { medicineIdRaw: "T010", medicineId: 10, name: "Vitamin B1", quantity: 30, unit: "Viên", usage: "1 viên/ngày" },
    ];
    await upsertPrescriptionMedicines(PRESC_CODE_1, newMedicines);

    const rows = await query<{ name: string }>(
      "SELECT name FROM vietmis_prescription_medicines WHERE prescription_code = $1 ORDER BY sort_order",
      [PRESC_CODE_1],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]?.name).toBe("Vitamin B1");
  });

  test("upsertPrescriptionMedicines empty — clears rows", async () => {
    await upsertPrescriptionMedicines(PRESC_CODE_1, []);

    const rows = await query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM vietmis_prescription_medicines WHERE prescription_code = $1",
      [PRESC_CODE_1],
    );
    expect(rows.rows[0]?.count).toBe("0");
  });
});

// ── 14–15: Patient file upserts ────────────────────────────────────────────

describe("patient file upserts", () => {
  test("upsertPatientFile — creates file row", async () => {
    const fileInsert: VietmisPatientFileInsert = {
      patient_code:    PATIENT_CODE,
      file_date_raw:   "10/03/2026",
      title:           "X-quang cột sống",
      file_group:      "Hình ảnh",
      note:            "Chụp thẳng nghiêng",
      file_type:       "jpg",
      source_url:      "https://vietmis.vn/files/test.jpg",
      minio_key:       null,
      file_url:        null,
      upload_status:   "pending",
      first_synced_at: new Date(),
      last_synced_at:  new Date(),
    };

    await upsertPatientFile(fileInsert);

    const row = await query<{
      patient_code:  string;
      title:         string;
      file_type:     string;
      source_url:    string;
      upload_status: string;
      minio_key:     string | null;
    }>(
      `SELECT patient_code, title, file_type, source_url, upload_status, minio_key
         FROM vietmis_patient_files
        WHERE patient_code = $1 AND title = $2`,
      [PATIENT_CODE, "X-quang cột sống"],
    );

    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]?.title).toBe("X-quang cột sống");
    expect(row.rows[0]?.file_type).toBe("jpg");
    expect(row.rows[0]?.source_url).toBe("https://vietmis.vn/files/test.jpg");
    expect(row.rows[0]?.upload_status).toBe("pending");
    expect(row.rows[0]?.minio_key).toBeNull();
  });

  test("upsertPatientFile COALESCE minio_key — not overwritten by null", async () => {
    // Simulate post-upload
    await query(
      `UPDATE vietmis_patient_files
          SET minio_key = $1, file_url = $2, upload_status = 'uploaded'
        WHERE patient_code = $3 AND title = $4`,
      ["patients/BN991002001/files/xquang.jpg", "https://minio.local/test.jpg", PATIENT_CODE, "X-quang cột sống"],
    );

    // Re-upsert with null minio_key — should not overwrite
    const refreshInsert: VietmisPatientFileInsert = {
      patient_code:    PATIENT_CODE,
      file_date_raw:   "10/03/2026",
      title:           "X-quang cột sống",
      file_group:      "Hình ảnh",
      note:            "Chụp thẳng nghiêng",
      file_type:       "jpg",
      source_url:      "https://vietmis.vn/files/test_v2.jpg",
      minio_key:       null,
      file_url:        null,
      upload_status:   "pending",
      first_synced_at: new Date(),
      last_synced_at:  new Date(),
    };
    await upsertPatientFile(refreshInsert);

    const row = await query<{ minio_key: string | null; source_url: string; upload_status: string }>(
      "SELECT minio_key, source_url, upload_status FROM vietmis_patient_files WHERE patient_code = $1 AND title = $2",
      [PATIENT_CODE, "X-quang cột sống"],
    );
    expect(row.rows[0]?.minio_key).toBe("patients/BN991002001/files/xquang.jpg");
    expect(row.rows[0]?.source_url).toBe("https://vietmis.vn/files/test_v2.jpg");
    expect(row.rows[0]?.upload_status).toBe("pending");
  });
});

// ── 16: Light upsert second prescription ───────────────────────────────────

describe("light upsert second prescription", () => {
  test("upsertVietmisPrescriptionRow creates new prescription via light path", async () => {
    const lightNew: VietmisPrescriptionInsert = {
      prescription_code:  PRESC_CODE_2,
      patient_code:       PATIENT_CODE,
      row_id:             "8888",
      reason_for_visit:   null,
      diagnosis:          "Viêm khớp gối",
      next_exam_date_raw: null,
      next_exam_date_at:  null,
      doctor_name:        "BS. Tran",
      created_date_raw:   "20/03/2026 14:00",
      created_at:         null,
      raw_data:           null,
      first_synced_at:    new Date(),
      last_synced_at:     new Date(),
    };
    await upsertVietmisPrescriptionRow(lightNew);

    const row = await query<{ prescription_code: string; patient_code: string; diagnosis: string }>(
      "SELECT prescription_code, patient_code, diagnosis FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE_2],
    );
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]?.patient_code).toBe(PATIENT_CODE);
    expect(row.rows[0]?.diagnosis).toBe("Viêm khớp gối");
  });
});
