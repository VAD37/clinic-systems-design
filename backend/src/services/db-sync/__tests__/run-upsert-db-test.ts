/**
 * run-upsert-db-test.ts — Integration tests for db-sync upsert functions.
 *
 * Tests the full DB write pipeline using static typed seed data (no live crawl).
 * Covers: upsertClientFromProfile, upsertVietmisPatient, upsertVietmisPrescription,
 *         upsertVietmisPrescriptionRow, upsertPrescriptionMedicines, upsertPatientFile.
 *
 * Requires: clinic_test DB initialized (npm run db:init:test).
 * Run:      npm run test:upsert:db
 *           (sets DB_NAME=clinic_test via cross-env)
 *
 * Seed codes: BN991002... / DT991002... — never clashes with real vietmis data.
 * Cleanup: deletes all seed rows after each test group.
 */

import { query } from "../../../db/client";
import {
  upsertClientFromProfile,
  upsertVietmisPatient,
  hasHealthyPatientClientLink,
  forcePatientClientLink,
  upsertPatientFile,
} from "../upsert-patients";
import {
  upsertVietmisPrescription,
  upsertVietmisPrescriptionRow,
  upsertPrescriptionMedicines,
} from "../upsert-prescriptions";
import type {
  CrawlerPatientProfile,
  CrawlerPrescriptionListRow,
  CrawlerPrescriptionDetail,
  CrawlerMedicineItem,
  VietmisPrescriptionInsert,
  VietmisPatientFileInsert,
} from "../../../shared/schema";

// ── Safety guard ──────────────────────────────────────────────────────────────

if (process.env["DB_NAME"] !== "clinic_test") {
  console.error(
    "ABORT: DB_NAME is not 'clinic_test'. Run via: npm run test:upsert:db",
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
  createdAtUnix:  null,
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

// ── Cleanup helper ────────────────────────────────────────────────────────────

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

async function testUpsertClientFromProfile(): Promise<void> {
  console.log("\n── upsertClientFromProfile ──────────────────────────────");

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

  check("creates exactly 1 client row", row.rows.length, 1);
  check("full_name",         row.rows[0]?.full_name,         PROFILE_MALE.name);
  check("phone_normalized",  row.rows[0]?.phone_normalized,  PROFILE_MALE.phoneNormalized);
  check("patient_code",      row.rows[0]?.patient_code,      PATIENT_CODE);

  // Idempotency: second call returns same UUID
  const clientId2 = await upsertClientFromProfile(PROFILE_MALE);
  check("idempotent: same UUID on second call", clientId1, clientId2);

  const countRes = await query<{ count: string }>(
    "SELECT COUNT(*) AS count FROM clients WHERE patient_code = $1",
    [PATIENT_CODE],
  );
  check("idempotent: still exactly 1 row after second call", countRes.rows[0]?.count, "1");
}

async function testUpsertVietmisPatient(): Promise<void> {
  console.log("\n── upsertVietmisPatient ─────────────────────────────────");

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

  check("creates exactly 1 vietmis_patients row", row.rows.length, 1);
  check("client_id linked",        row.rows[0]?.client_id,         clientId);
  check("full_name",               row.rows[0]?.full_name,         PROFILE_MALE.name);
  check("age_birth_raw",           row.rows[0]?.age_birth_raw,     "1990 (35T)");
  check("gender_raw",              row.rows[0]?.gender_raw,        "Nam");
  check("gender mapped to male",   row.rows[0]?.gender,            "male");
  check("phone_raw",               row.rows[0]?.phone_raw,         "0900000000");
  check("phone_normalized",        row.rows[0]?.phone_normalized,  "+84900000000");
  check("created_date_raw",        row.rows[0]?.created_date_raw,  "01/01/2026");
  check("last_exam_date_raw",      row.rows[0]?.last_exam_date_raw, "15/03/2026");
}

async function testUpsertVietmisPatientGenderFemale(): Promise<void> {
  console.log("\n── upsertVietmisPatient gender female ───────────────────");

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
  check("Nữ → female", row.rows[0]?.gender, "female");
}

async function testUpsertVietmisPatientCoalesceClientId(): Promise<void> {
  console.log("\n── upsertVietmisPatient COALESCE: client_id never overwritten ──");

  // First upsert establishes client_id
  const clientId = await upsertClientFromProfile(PROFILE_MALE);
  await upsertVietmisPatient(PROFILE_MALE, clientId);

  // Second upsert with a different (bogus) clientId should NOT overwrite
  await upsertVietmisPatient(PROFILE_MALE, "00000000-0000-0000-0000-000000000000");

  const row = await query<{ client_id: string }>(
    "SELECT client_id FROM vietmis_patients WHERE patient_code = $1",
    [PATIENT_CODE],
  );
  check("client_id preserved (COALESCE existing)", row.rows[0]?.client_id, clientId);
}

async function testUpsertVietmisPatientCoalesceCreatedDate(): Promise<void> {
  console.log("\n── upsertVietmisPatient COALESCE: created_date_raw preserved on empty ──");

  const clientId = await upsertClientFromProfile(PROFILE_MALE);
  await upsertVietmisPatient(PROFILE_MALE, clientId);  // seeds created_date_raw = "01/01/2026"

  // Second upsert with empty created_date_raw — should not overwrite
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
  check("created_date_raw preserved when new is empty",  row.rows[0]?.created_date_raw,   "01/01/2026");
  check("last_exam_date_raw preserved when new is empty", row.rows[0]?.last_exam_date_raw, "15/03/2026");
}

async function testForcePatientClientLinkRepair(): Promise<void> {
  console.log("\n── forcePatientClientLink: repair broken patient-client UUID link ──");

  const clientId = await upsertClientFromProfile(PROFILE_MALE);
  await upsertVietmisPatient(PROFILE_MALE, clientId);

  // Create an inconsistent link: point vietmis_patients.client_id to an unrelated client UUID.
  const wrongClientId = "00000000-0000-7000-8000-000000000042";
  await query(
    `INSERT INTO clients (id, patient_code, full_name, phone_normalized, tags, agent_notes)
     VALUES ($1, NULL, 'ORPHAN TEST', NULL, '{}', NULL)
     ON CONFLICT (id) DO NOTHING`,
    [wrongClientId],
  );
  await query(
    `UPDATE vietmis_patients
        SET client_id = $1
      WHERE patient_code = $2`,
    [wrongClientId, PATIENT_CODE],
  );

  const healthyBefore = await hasHealthyPatientClientLink(PATIENT_CODE);
  check("link marked unhealthy before repair", healthyBefore, false);

  await forcePatientClientLink(PATIENT_CODE, clientId);

  const healthyAfter = await hasHealthyPatientClientLink(PATIENT_CODE);
  check("link healthy after force repair", healthyAfter, true);

  const linkRow = await query<{ client_id: string }>(
    "SELECT client_id FROM vietmis_patients WHERE patient_code = $1",
    [PATIENT_CODE],
  );
  check("vietmis_patients.client_id restored", linkRow.rows[0]?.client_id, clientId);

  await query("DELETE FROM clients WHERE id = $1", [wrongClientId]);
}

async function testUpsertVietmisPrescription(): Promise<void> {
  console.log("\n── upsertVietmisPrescription ────────────────────────────");

  const clientId = await upsertClientFromProfile(PROFILE_MALE);
  await upsertVietmisPatient(PROFILE_MALE, clientId);
  await upsertVietmisPrescription(LIST_ROW, DETAIL);

  const row = await query<{
    prescription_code:  string;
    patient_code:       string;
    reason_for_visit:   string;
    diagnosis:          string;
    next_exam_date_raw: string;
    next_exam_date:     number | null;
    doctor_name:        string;
    created_at_unix:    number | null;
    vietmis_patient_id: number | null;
  }>(
    `SELECT prescription_code, patient_code, reason_for_visit, diagnosis,
            next_exam_date_raw, next_exam_date, doctor_name, created_at_unix, vietmis_patient_id
       FROM vietmis_prescriptions WHERE prescription_code = $1`,
    [PRESC_CODE_1],
  );

  check("creates exactly 1 prescription row",   row.rows.length,                   1);
  check("prescription_code",                    row.rows[0]?.prescription_code,    PRESC_CODE_1);
  check("patient_code",                         row.rows[0]?.patient_code,         PATIENT_CODE);
  check("reason_for_visit (from detail)",       row.rows[0]?.reason_for_visit,     DETAIL.reasonForVisit);
  check("diagnosis (detail overrides list)",    row.rows[0]?.diagnosis,            DETAIL.diagnosis);
  check("next_exam_date_raw",                   row.rows[0]?.next_exam_date_raw,   "01/04/2026");
  check("doctor_name",                          row.rows[0]?.doctor_name,          "BS. Nguyen");
  checkApprox("vietmis_patient_id FK populated", row.rows[0]?.vietmis_patient_id,
    (v) => v !== null && v !== undefined && parseInt(String(v), 10) > 0);

  const clientDates = await query<{
    last_examination_date: string | null;
    next_examination_date: string | null;
    last_diagnosis: string | null;
  }>(
    `SELECT last_examination_date, next_examination_date, last_diagnosis
       FROM clients
      WHERE patient_code = $1`,
    [PATIENT_CODE],
  );

  check(
    "client.last_examination_date is ISO date from latest prescription",
    clientDates.rows[0]?.last_examination_date,
    "2026-03-15",
  );
  check(
    "client.next_examination_date is ISO date from prescription revisit date",
    clientDates.rows[0]?.next_examination_date,
    "2026-04-01",
  );
  check(
    "client.last_diagnosis mirrors latest diagnosis",
    clientDates.rows[0]?.last_diagnosis,
    DETAIL.diagnosis,
  );
}

async function testUpsertVietmisPrescriptionDateParsing(): Promise<void> {
  console.log("\n── upsertVietmisPrescription: date → unix conversion ────");

  const row = await query<{
    next_exam_date: number | null;
    created_at_unix: number | null;
  }>(
    "SELECT next_exam_date, created_at_unix FROM vietmis_prescriptions WHERE prescription_code = $1",
    [PRESC_CODE_1],
  );

  checkApprox("next_exam_date is BIGINT > 0 (01/04/2026 parsed)",
    row.rows[0]?.next_exam_date,
    (v) => typeof v === "string" && parseInt(v as string, 10) > 0,
  );
  checkApprox("created_at_unix is BIGINT > 0 (15/03/2026 09:30 parsed)",
    row.rows[0]?.created_at_unix,
    (v) => typeof v === "string" && parseInt(v as string, 10) > 0,
  );
}

async function testUpsertVietmisPrescriptionCoalesces(): Promise<void> {
  console.log("\n── upsertVietmisPrescription COALESCE: existing diagnosis preserved when null ──");

  // Pass null diagnosis through both paths — SQL COALESCE(null, existing) keeps original.
  // CrawlerPrescriptionListRow.diagnosis is typed as string but upsert passes
  // `detail.diagnosis ?? listRow.diagnosis ?? null` so forcing both to null hits the guard.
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
  check("diagnosis preserved when null passed (COALESCE)", row.rows[0]?.diagnosis,        DETAIL.diagnosis);
  check("reason_for_visit updated (no COALESCE)",         row.rows[0]?.reason_for_visit, "Updated reason");
}

async function testUpsertVietmisPrescriptionRowLightUpsert(): Promise<void> {
  console.log("\n── upsertVietmisPrescriptionRow (light): preserves reason_for_visit ──");

  // reason_for_visit is already set from the full upsert above
  const lightRow: VietmisPrescriptionInsert = {
    prescription_code:  PRESC_CODE_1,
    patient_code:       PATIENT_CODE,
    row_id:             "9999",
    reason_for_visit:   null,          // activity poller does not have this
    diagnosis:          "Different diagnosis from activity feed",
    next_exam_date_raw: null,
    next_exam_date:     null,
    doctor_name:        "BS. Different",
    created_date_raw:   "15/03/2026 09:30",
    created_at_unix:    null,
    raw_data:           null,
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
  };
  await upsertVietmisPrescriptionRow(lightRow);

  const row = await query<{ reason_for_visit: string; diagnosis: string; doctor_name: string }>(
    "SELECT reason_for_visit, diagnosis, doctor_name FROM vietmis_prescriptions WHERE prescription_code = $1",
    [PRESC_CODE_1],
  );
  // reason_for_visit is not in the light upsert ON CONFLICT SET — existing value preserved
  check("reason_for_visit unchanged after light upsert", row.rows[0]?.reason_for_visit, "Updated reason");
  check("diagnosis updated by light upsert",             row.rows[0]?.diagnosis,        "Different diagnosis from activity feed");
  check("doctor_name updated by light upsert",           row.rows[0]?.doctor_name,      "BS. Different");
}

async function testUpsertPrescriptionMedicines(): Promise<void> {
  console.log("\n── upsertPrescriptionMedicines ──────────────────────────");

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

  check("inserts 2 medicine rows",           rows.rows.length,              2);
  check("row 0: name",                       rows.rows[0]?.name,            "Paracetamol 500mg");
  check("row 0: quantity",                   rows.rows[0]?.quantity,        20);
  check("row 0: unit",                       rows.rows[0]?.unit,            "Viên");
  check("row 0: medicine_id_raw",            rows.rows[0]?.medicine_id_raw, "T001");
  check("row 0: medicine_id",                rows.rows[0]?.medicine_id,     1);
  check("row 1: name",                       rows.rows[1]?.name,            "Diclofenac 50mg");
  checkApprox("row 0: vietmis_prescription_id FK populated",
    rows.rows[0]?.vietmis_prescription_id,
    (v) => v !== null && v !== undefined && parseInt(String(v), 10) > 0,
  );
}

async function testUpsertPrescriptionMedicinesDeleteReinsert(): Promise<void> {
  console.log("\n── upsertPrescriptionMedicines: delete+reinsert replaces list ──");

  const newMedicines: CrawlerMedicineItem[] = [
    { medicineIdRaw: "T010", medicineId: 10, name: "Vitamin B1", quantity: 30, unit: "Viên", usage: "1 viên/ngày" },
  ];
  await upsertPrescriptionMedicines(PRESC_CODE_1, newMedicines);

  const rows = await query<{ name: string }>(
    "SELECT name FROM vietmis_prescription_medicines WHERE prescription_code = $1 ORDER BY sort_order",
    [PRESC_CODE_1],
  );
  check("old medicines replaced: only 1 row remains", rows.rows.length, 1);
  check("new medicine name",                          rows.rows[0]?.name, "Vitamin B1");
}

async function testUpsertPrescriptionMedicinesEmpty(): Promise<void> {
  console.log("\n── upsertPrescriptionMedicines: empty list clears rows ──");

  await upsertPrescriptionMedicines(PRESC_CODE_1, []);

  const rows = await query<{ count: string }>(
    "SELECT COUNT(*) AS count FROM vietmis_prescription_medicines WHERE prescription_code = $1",
    [PRESC_CODE_1],
  );
  check("all medicines deleted when list is empty", rows.rows[0]?.count, "0");
}

async function testUpsertPatientFile(): Promise<void> {
  console.log("\n── upsertPatientFile ────────────────────────────────────");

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

  check("creates exactly 1 file row",    row.rows.length,               1);
  check("title",                         row.rows[0]?.title,            "X-quang cột sống");
  check("file_type",                     row.rows[0]?.file_type,        "jpg");
  check("source_url",                    row.rows[0]?.source_url,       "https://vietmis.vn/files/test.jpg");
  check("upload_status",                 row.rows[0]?.upload_status,    "pending");
  check("minio_key is null initially",   row.rows[0]?.minio_key,         null);
}

async function testUpsertPatientFileCoalesceMiniKey(): Promise<void> {
  console.log("\n── upsertPatientFile COALESCE: minio_key not overwritten by null ──");

  // Simulate post-upload: update source_url+minio_key
  await query(
    `UPDATE vietmis_patient_files
        SET minio_key = $1, file_url = $2, upload_status = 'uploaded'
      WHERE patient_code = $3 AND title = $4`,
    ["patients/BN991002001/files/xquang.jpg", "https://minio.local/test.jpg", PATIENT_CODE, "X-quang cột sống"],
  );

  // Re-upsert (e.g. refresh run) with null minio_key — should not overwrite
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
  check("minio_key preserved by COALESCE", row.rows[0]?.minio_key,    "patients/BN991002001/files/xquang.jpg");
  check("source_url updated to new value", row.rows[0]?.source_url,   "https://vietmis.vn/files/test_v2.jpg");
  check("upload_status updated",           row.rows[0]?.upload_status, "pending");
}

async function testLightUpsertSecondPrescription(): Promise<void> {
  console.log("\n── upsertVietmisPrescriptionRow: new prescription via light path ──");

  const lightNew: VietmisPrescriptionInsert = {
    prescription_code:  PRESC_CODE_2,
    patient_code:       PATIENT_CODE,
    row_id:             "8888",
    reason_for_visit:   null,
    diagnosis:          "Viêm khớp gối",
    next_exam_date_raw: null,
    next_exam_date:     null,
    doctor_name:        "BS. Tran",
    created_date_raw:   "20/03/2026 14:00",
    created_at_unix:    null,
    raw_data:           null,
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
  };
  await upsertVietmisPrescriptionRow(lightNew);

  const row = await query<{ prescription_code: string; patient_code: string; diagnosis: string }>(
    "SELECT prescription_code, patient_code, diagnosis FROM vietmis_prescriptions WHERE prescription_code = $1",
    [PRESC_CODE_2],
  );
  check("creates new prescription via light path", row.rows.length, 1);
  check("patient_code correctly linked",           row.rows[0]?.patient_code, PATIENT_CODE);
  check("diagnosis stored",                        row.rows[0]?.diagnosis,    "Viêm khớp gối");
}

// ═════════════════════════════════════════════════════════════════════════════
// RUNNER
// ═════════════════════════════════════════════════════════════════════════════

async function run(): Promise<void> {
  console.log(`\nDB-sync upsert integration tests (DB: ${process.env["DB_NAME"]})`);
  console.log("═".repeat(55));

  await cleanup();

  // ── Client + patient upserts ──────────────────────────────────────────────
  await testUpsertClientFromProfile();
  await cleanup();

  await testUpsertVietmisPatient();
  await cleanup();

  await testUpsertVietmisPatientGenderFemale();
  await cleanup();

  await testUpsertVietmisPatientCoalesceClientId();
  await cleanup();

  await testUpsertVietmisPatientCoalesceCreatedDate();
  await testForcePatientClientLinkRepair();

  // ── Prescription upserts (patient already in DB from above) ──────────────
  await testUpsertVietmisPrescription();
  await testUpsertVietmisPrescriptionDateParsing();
  await testUpsertVietmisPrescriptionCoalesces();
  await testUpsertVietmisPrescriptionRowLightUpsert();

  // ── Medicines ─────────────────────────────────────────────────────────────
  await testUpsertPrescriptionMedicines();
  await testUpsertPrescriptionMedicinesDeleteReinsert();
  await testUpsertPrescriptionMedicinesEmpty();

  // ── Patient files ─────────────────────────────────────────────────────────
  await testUpsertPatientFile();
  await testUpsertPatientFileCoalesceMiniKey();

  // ── Second prescription via light path ───────────────────────────────────
  await testLightUpsertSecondPrescription();

  // ── Final cleanup ─────────────────────────────────────────────────────────
  await cleanup();
  console.log("\nSeed data cleaned up.");

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log(`\n${"─".repeat(55)}`);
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
