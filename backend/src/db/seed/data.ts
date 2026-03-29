/**
 * db/seed/data.ts — Typed seed data for clinic_test database.
 *
 * All codes use BN9901 / DT9901 prefix — never collides with real vietmis data.
 * Patient names and diagnoses taken from real clinic records (Bs. Nguyễn Văn B).
 * Dates use relative offsets from "today" so scenarios stay valid over time.
 *
 * Scenarios:
 *   P01 — Nguyễn Văn An      — phone, 2 prescriptions, exam +14d → medicine_delivery due NOW
 *   P02 — Nguyễn Văn An    — phone only, 1 prescription, exam +30d → return_reminder in 29d
 *   P03 — Nguyễn Văn An        — NO phone, 1 prescription → medicine_delivery (skip + log)
 *   P04 — Nguyễn Văn An     — phone, exam was yesterday → post_checkup in 2d
 *   P05 — Nguyễn Văn An — phone(weird dataset), no prescriptions → no workflow
 *   P06 — Nguyễn Văn An — phone, no next exam date → medicine_delivery due (no reminder)
 *   P07 — Nguyễn Văn An — phone, exam tomorrow → return_reminder due NOW
 *   P08 — Nguyễn Văn An        — phone, workflow DONE (historical)
 */

import type {
  ClientInsert,
  VietmisPatientInsert,
  VietmisPrescriptionInsert,
  VietmisPrescriptionMedicineInsert,
} from "../../shared/schema";

// ── Time helpers ──────────────────────────────────────────────────────────────

const NOW_UNIX = Math.floor(Date.now() / 1000);
const DAY      = 86400;

function daysFromNow(n: number): number  { return NOW_UNIX + n * DAY; }
function daysAgo(n: number): number      { return NOW_UNIX - n * DAY; }
function dateStr(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
}

// ── Client IDs — all-hex UUIDs with recognisable prefix ─────────────────────
// "5eed" ≈ "seed" but is valid hex (5, e, e, d).  Truncation pattern: '01960000-5eed-%'

export const CLIENT_IDS = {
  P01: "01960000-5eed-7001-0000-000099000001",
  P02: "01960000-5eed-7001-0000-000099000002",
  P03: "01960000-5eed-7001-0000-000099000003",
  P04: "01960000-5eed-7001-0000-000099000004",
  P05: "01960000-5eed-7001-0000-000099000005",
  P06: "01960000-5eed-7001-0000-000099000006",
  P07: "01960000-5eed-7001-0000-000099000007",
  P08: "01960000-5eed-7001-0000-000099000008",
} as const;

// ── Clients ───────────────────────────────────────────────────────────────────

export const CLIENTS = [
  // P01: Nguyễn Văn An — phone (no Zalo), exam in 14d → medicine_delivery pending NOW
  {
    id:                       CLIENT_IDS.P01,
    patient_code:             "BN990101001",
    zalo_contact_id:          null,
    full_name:                "Nguyễn Văn An",
    birth_year:               1949,
    gender:                   "female" as const,
    phone_normalized:         "+84900000000",//@ 0900000000 is test phone number so zalo dont trigger random people. this number is safe to reuse on another test data
    address:                  "45 Nguyễn Thị Minh Khai, Q3, TP.HCM",
    job:                      null,
    profile_image_url:        null,
    latest_prescription_code: "DT990101002",
    next_appointment:         new Date(daysFromNow(14) * 1000),
    tags:                     [] as string[],
    agent_notes:              null,
  },
  // P02: Nguyễn Văn An — phone only (no Zalo), exam in 30d → return_reminder in 29d
  {
    id:                       CLIENT_IDS.P02,
    patient_code:             "BN990101002",
    zalo_contact_id:          null,
    full_name:                "Nguyễn Văn An",
    birth_year:               1954,
    gender:                   "female" as const,
    phone_normalized:         "+84900000000",//0900000000 is phone number did not trigger zalo OA since it is not friend on zalo. so the only way for this phone receive message is through ZBS template
    address:                  "12 Lê Duẩn, Q1, TP.HCM",
    job:                      null,
    profile_image_url:        null,
    latest_prescription_code: "DT990101003",
    next_appointment:         new Date(daysFromNow(30) * 1000),
    tags:                     [] as string[],
    agent_notes:              null,
  },
  // P03: Nguyễn Văn An — NO phone → workflow will skip + log
  {
    id:                       CLIENT_IDS.P03,
    patient_code:             "BN990101003",
    zalo_contact_id:          null,
    full_name:                "Nguyễn Văn An",
    birth_year:               1986,
    gender:                   "male" as const,
    phone_normalized:         null,
    address:                  null,
    job:                      null,
    profile_image_url:        null,
    latest_prescription_code: "DT990101004",
    next_appointment:         new Date(daysFromNow(28) * 1000),
    tags:                     [] as string[],
    agent_notes:              null,
  },
  // P04: Nguyễn Văn An — exam was yesterday → post_checkup in 2d
  {
    id:                       CLIENT_IDS.P04,
    patient_code:             "BN990101004",
    zalo_contact_id:          null,
    full_name:                "Nguyễn Văn An",
    birth_year:               1964,
    gender:                   "female" as const,
    phone_normalized:         "+84900000000",
    address:                  "78 Lê Văn Sỹ, Q3, TP.HCM",
    job:                      null,
    profile_image_url:        null,
    latest_prescription_code: "DT990101005",
    next_appointment:         new Date(daysAgo(1) * 1000),
    tags:                     [] as string[],
    agent_notes:              null,
  },
  // P05: Nguyễn Văn An — no prescriptions → no workflow
  {
    id:                       CLIENT_IDS.P05,
    patient_code:             "BN990101005",
    zalo_contact_id:          null,
    full_name:                "Nguyễn Văn An",
    birth_year:               1942,
    gender:                   "female" as const,
    phone_normalized:         "0900000000",//reuse but this phone number is weird number and not follow standard to test if integration still working
    address:                  "99 Đinh Tiên Hoàng, Q1, TP.HCM",
    job:                      null,
    profile_image_url:        null,
    latest_prescription_code: null,
    next_appointment:         null,
    tags:                     [] as string[],
    agent_notes:              null,
  },
  // P06: Nguyễn Văn An — no next exam date → medicine_delivery due (no reminder)
  {
    id:                       CLIENT_IDS.P06,
    patient_code:             "BN990101006",
    zalo_contact_id:          null,
    full_name:                "Nguyễn Văn An",
    birth_year:               1998,
    gender:                   "female" as const,
    phone_normalized:         "+84900000000",
    address:                  null,
    job:                      null,
    profile_image_url:        null,
    latest_prescription_code: "DT990101008",
    next_appointment:         null,
    tags:                     [] as string[],
    agent_notes:              null,
  },
  // P07: Nguyễn Văn An — exam tomorrow → return_reminder due NOW
  {
    id:                       CLIENT_IDS.P07,
    patient_code:             "BN990101007",
    zalo_contact_id:          null,
    full_name:                "Nguyễn Văn An",
    birth_year:               1954,
    gender:                   "female" as const,
    phone_normalized:         "+84900000000",
    address:                  "234 Cách Mạng Tháng Tám, Q10, TP.HCM",
    job:                      null,
    profile_image_url:        null,
    latest_prescription_code: "DT990101010",
    next_appointment:         new Date(daysFromNow(1) * 1000),
    tags:                     [] as string[],
    agent_notes:              null,
  },
  // P08: Nguyễn Văn An — workflow DONE (historical)
  {
    id:                       CLIENT_IDS.P08,
    patient_code:             "BN990101008",
    zalo_contact_id:          null,
    full_name:                "Nguyễn Văn An",
    birth_year:               1964,
    gender:                   "female" as const,
    phone_normalized:         "+84900000000",
    address:                  "56 Trần Phú, Q5, TP.HCM",
    job:                      null,
    profile_image_url:        null,
    latest_prescription_code: "DT990101011",
    next_appointment:         new Date(daysAgo(45) * 1000),
    tags:                     [] as string[],
    agent_notes:              null,
  },
] satisfies ClientInsert[];

// ── Vietmis Patients ──────────────────────────────────────────────────────────

export const VIETMIS_PATIENTS = [
  // P01
  {
    patient_code:       "BN990101001",
    client_id:          CLIENT_IDS.P01,
    full_name:          "Nguyễn Văn An",
    age_birth_raw:      "1949 (77T)",
    gender_raw:         "Nữ",
    gender:             "female" as const,
    phone_raw:          "0900000000",
    phone_normalized:   "+84900000000",
    address:            "45 Nguyễn Thị Minh Khai, Q3, TP.HCM",
    job:                null,
    notes:              null,
    image_url:          null,
    image_minio_key:    null,
    created_date_raw:   "30/08/2025",
    last_exam_date_raw: dateStr(daysAgo(14)),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },
  // P02
  {
    patient_code:       "BN990101002",
    client_id:          CLIENT_IDS.P02,
    full_name:          "Nguyễn Văn An",
    age_birth_raw:      "1954 (72T)",
    gender_raw:         "Nữ",
    gender:             "female" as const,
    phone_raw:          "0900000000",
    phone_normalized:   "+84900000000",
    address:            "12 Lê Duẩn, Q1, TP.HCM",
    job:                null,
    notes:              null,
    image_url:          null,
    image_minio_key:    null,
    created_date_raw:   "13/01/2026",
    last_exam_date_raw: dateStr(daysAgo(5)),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },
  // P03 — no phone
  {
    patient_code:       "BN990101003",
    client_id:          CLIENT_IDS.P03,
    full_name:          "Nguyễn Văn An",
    age_birth_raw:      "1986 (40T)",
    gender_raw:         "Nam",
    gender:             "male" as const,
    phone_raw:          null,
    phone_normalized:   null,
    address:            null,
    job:                null,
    notes:              null,
    image_url:          null,
    image_minio_key:    null,
    created_date_raw:   "07/02/2026",
    last_exam_date_raw: dateStr(daysAgo(7)),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },
  // P04 — exam was yesterday
  {
    patient_code:       "BN990101004",
    client_id:          CLIENT_IDS.P04,
    full_name:          "Nguyễn Văn An",
    age_birth_raw:      "1964 (62T)",
    gender_raw:         "Nữ",
    gender:             "female" as const,
    phone_raw:          "0900000000",
    phone_normalized:   "+84900000000",
    address:            "78 Lê Văn Sỹ, Q3, TP.HCM",
    job:                null,
    notes:              null,
    image_url:          null,
    image_minio_key:    null,
    created_date_raw:   "19/02/2024",
    last_exam_date_raw: dateStr(daysAgo(1)),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },
  // P05 — no prescriptions
  {
    patient_code:       "BN990101005",
    client_id:          CLIENT_IDS.P05,
    full_name:          "Nguyễn Văn An",
    age_birth_raw:      "1942 (84T)",
    gender_raw:         "Nữ",
    gender:             "female" as const,
    phone_raw:          "0900000000",
    phone_normalized:   "+84900000000",
    address:            "99 Đinh Tiên Hoàng, Q1, TP.HCM",
    job:                null,
    notes:              null,
    image_url:          null,
    image_minio_key:    null,
    created_date_raw:   "20/03/2026",
    last_exam_date_raw: null,
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },
  // P06 — no next exam date on prescription
  {
    patient_code:       "BN990101006",
    client_id:          CLIENT_IDS.P06,
    full_name:          "Nguyễn Văn An",
    age_birth_raw:      "1998 (28T)",
    gender_raw:         "Nữ",
    gender:             "female" as const,
    phone_raw:          "0900000000",
    phone_normalized:   "+84900000000",
    address:            null,
    job:                null,
    notes:              null,
    image_url:          null,
    image_minio_key:    null,
    created_date_raw:   "31/01/2024",
    last_exam_date_raw: dateStr(daysAgo(3)),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },
  // P07 — exam tomorrow
  {
    patient_code:       "BN990101007",
    client_id:          CLIENT_IDS.P07,
    full_name:          "Nguyễn Văn An",
    age_birth_raw:      "1954 (72T)",
    gender_raw:         "Nữ",
    gender:             "female" as const,
    phone_raw:          "0900000000",
    phone_normalized:   "+84900000000",
    address:            "234 Cách Mạng Tháng Tám, Q10, TP.HCM",
    job:                null,
    notes:              null,
    image_url:          null,
    image_minio_key:    null,
    created_date_raw:   "16/06/2025",
    last_exam_date_raw: dateStr(daysAgo(30)),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },
  // P08 — workflow done
  {
    patient_code:       "BN990101008",
    client_id:          CLIENT_IDS.P08,
    full_name:          "Nguyễn Văn An",
    age_birth_raw:      "1964 (62T)",
    gender_raw:         "Nữ",
    gender:             "female" as const,
    phone_raw:          "0900000000",
    phone_normalized:   "+84900000000",
    address:            "56 Trần Phú, Q5, TP.HCM",
    job:                null,
    notes:              null,
    image_url:          null,
    image_minio_key:    null,
    created_date_raw:   "24/02/2025",
    last_exam_date_raw: dateStr(daysAgo(75)),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },
] satisfies VietmisPatientInsert[];

// ── Prescriptions ─────────────────────────────────────────────────────────────

const DOCTOR = "Bs. Nguyễn Văn B";

export const PRESCRIPTIONS = [
  // ── P01 — Nguyễn Văn An: Gãy lại xương đùi P (2 prescriptions) ─────────────
  {
    prescription_code:  "DT990101001",
    patient_code:       "BN990101001",
    row_id:             "9901",
    reason_for_visit:   "Đau khớp háng phải, té ngã",
    diagnosis:          "Gãy lại xương đùi P/ KHX mổ 06/09/2025",
    next_exam_date_raw: dateStr(daysAgo(14)),
    next_exam_date:     daysAgo(14),
    doctor_name:        DOCTOR,
    created_date_raw:   `${dateStr(daysAgo(44))} 09:00`,
    created_at_unix:    daysAgo(44),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },
  {
    prescription_code:  "DT990101002",
    patient_code:       "BN990101001",
    row_id:             "9902",
    reason_for_visit:   "Tái khám sau mổ - đau vùng xương đùi",
    diagnosis:          "Gãy lại xương đùi P/ KHX 2 năm mổ 06/09/2025",
    next_exam_date_raw: dateStr(daysFromNow(14)),
    next_exam_date:     daysFromNow(14),
    doctor_name:        DOCTOR,
    created_date_raw:   `${dateStr(daysAgo(14))} 10:30`,
    created_at_unix:    daysAgo(14),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },

  // ── P02 — Nguyễn Văn An: OA CSTL, TVDD L4/5 ───────────────────────────────
  {
    prescription_code:  "DT990101003",
    patient_code:       "BN990101002",
    row_id:             "9903",
    reason_for_visit:   "Đau lưng, đau cột sống thắt lưng lan xuống chân",
    diagnosis:          "OA CSTL, TVDD L4/5, HOS",
    next_exam_date_raw: dateStr(daysFromNow(30)),
    next_exam_date:     daysFromNow(30),
    doctor_name:        DOCTOR,
    created_date_raw:   `${dateStr(daysAgo(5))} 14:00`,
    created_at_unix:    daysAgo(5),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },

  // ── P03 — Nguyễn Văn An: Gãy điểm bám DCCT, DCCS (no phone) ──────────────────
  {
    prescription_code:  "DT990101004",
    patient_code:       "BN990101003",
    row_id:             "9904",
    reason_for_visit:   "Chấn thương gối trái, mất vững gối",
    diagnosis:          "Gãy điểm bám DCCT, DCCS gối trái 05/02/26",
    next_exam_date_raw: dateStr(daysFromNow(28)),
    next_exam_date:     daysFromNow(28),
    doctor_name:        DOCTOR,
    created_date_raw:   `${dateStr(daysAgo(7))} 08:30`,
    created_at_unix:    daysAgo(7),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },

  // ── P04 — Nguyễn Văn An: Viêm khớp háng (exam was yesterday) ───────────────
  {
    prescription_code:  "DT990101005",
    patient_code:       "BN990101004",
    row_id:             "9905",
    reason_for_visit:   "Đau khớp háng phải, đau gối hai bên",
    diagnosis:          "Viêm khớp háng / Thoái hoá khớp gối P > T",
    next_exam_date_raw: dateStr(daysAgo(1)),
    next_exam_date:     daysAgo(1),
    doctor_name:        DOCTOR,
    created_date_raw:   `${dateStr(daysAgo(31))} 11:00`,
    created_at_unix:    daysAgo(31),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },

  // ── P06 — Nguyễn Văn An: Gãy mâm chày (no next exam date) ─────────────
  {
    prescription_code:  "DT990101008",
    patient_code:       "BN990101006",
    row_id:             "9908",
    reason_for_visit:   "Tái khám sau mổ, đau chân phải",
    diagnosis:          "LDC mchay STO 15/03/26 / Gãy mâm chày trong chân phải mổ 22/11/2023",
    next_exam_date_raw: null,
    next_exam_date:     null,
    doctor_name:        DOCTOR,
    created_date_raw:   `${dateStr(daysAgo(3))} 15:30`,
    created_at_unix:    daysAgo(3),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },

  // ── P07 — Nguyễn Văn An: Đau TK toạ (exam tomorrow, 2 prescriptions) ────
  {
    prescription_code:  "DT990101009",
    patient_code:       "BN990101007",
    row_id:             "9909",
    reason_for_visit:   "Đau chân phải, tê bì theo đường thần kinh toạ",
    diagnosis:          "Đau TK toạ P / Thoái hoá khớp gối phải > trái",
    next_exam_date_raw: dateStr(daysAgo(30)),
    next_exam_date:     daysAgo(30),
    doctor_name:        DOCTOR,
    created_date_raw:   `${dateStr(daysAgo(65))} 09:00`,
    created_at_unix:    daysAgo(65),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },
  {
    prescription_code:  "DT990101010",
    patient_code:       "BN990101007",
    row_id:             "9910",
    reason_for_visit:   "Tái khám đau thần kinh toạ phải, đau gối nặng hơn",
    diagnosis:          "Đau TK toạ P / Thoái hoá khớp gối phải > trái, vẹo ngoài gối phải",
    next_exam_date_raw: dateStr(daysFromNow(1)),
    next_exam_date:     daysFromNow(1),
    doctor_name:        DOCTOR,
    created_date_raw:   `${dateStr(daysAgo(30))} 10:00`,
    created_at_unix:    daysAgo(30),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },

  // ── P08 — Nguyễn Văn An: OA gối (workflow done) ────────────────────────────────
  {
    prescription_code:  "DT990101011",
    patient_code:       "BN990101008",
    row_id:             "9911",
    reason_for_visit:   "Đau gối trái, cổ chân phải đau sau mổ",
    diagnosis:          "VGCK + OA gối T / Hàn khớp cổ chân phải thất bại mổ NSG 23/02/2025",
    next_exam_date_raw: dateStr(daysAgo(45)),
    next_exam_date:     daysAgo(45),
    doctor_name:        DOCTOR,
    created_date_raw:   `${dateStr(daysAgo(75))} 09:00`,
    created_at_unix:    daysAgo(75),
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { source: "seed" },
  },
] satisfies VietmisPrescriptionInsert[];

// ── Prescription medicines ────────────────────────────────────────────────────

export const MEDICINES = [
  // ── DT990101002 — P01 latest (6 medicines: bone + pain, Group C) ────────────
  // Mobic, Zanicidol, Omeraz, Magie B6, Calci D3 Boston, Regabin
  { prescription_code: "DT990101002", sort_order: 0, medicine_id_raw: "101", medicine_id: 101, name: "Mobic 7.5mg",       quantity: 20, unit: "viên", usage: "Sáng: 1 viên, Chiều: 1 viên - Sau ăn no" },
  { prescription_code: "DT990101002", sort_order: 1, medicine_id_raw: "205", medicine_id: 205, name: "Zanicidol",         quantity: 20, unit: "viên", usage: "Sáng: 01 viên, Chiều: 01 viên - Sau ăn" },
  { prescription_code: "DT990101002", sort_order: 2, medicine_id_raw: "312", medicine_id: 312, name: "Omeraz",            quantity: 20, unit: "viên", usage: "Sáng: 01 viên, Chiều: 01 viên - Trước ăn" },
  { prescription_code: "DT990101002", sort_order: 3, medicine_id_raw: "88",  medicine_id: 88,  name: "Magie B6",          quantity: 20, unit: "viên", usage: "Sáng: 01 viên, Chiều: 01 viên - Sau ăn" },
  { prescription_code: "DT990101002", sort_order: 4, medicine_id_raw: "44",  medicine_id: 44,  name: "Calci D3 Boston",   quantity: 20, unit: "viên", usage: "Sáng: 01 viên, Chiều: 01 viên - Sau ăn" },
  { prescription_code: "DT990101002", sort_order: 5, medicine_id_raw: "300", medicine_id: 300, name: "Regabin",           quantity: 10, unit: "viên", usage: "Tối: 01 viên - Trước ngủ" },

  // ── DT990101003 — P02 (6 medicines: OA + knee brace, Group B) ───────────────
  // Etodagim, Zanicidol, Omeraz, Piascledine 300, Diahasan 50mg, Bó gối PJ 851
  { prescription_code: "DT990101003", sort_order: 0, medicine_id_raw: "501", medicine_id: 501, name: "Etodagim (Etodolac) 200mg", quantity: 20, unit: "viên", usage: "Sáng 1 viên, Chiều 1 viên - Sau ăn" },
  { prescription_code: "DT990101003", sort_order: 1, medicine_id_raw: "205", medicine_id: 205, name: "Zanicidol",                quantity: 20, unit: "viên", usage: "Sáng: 01 viên, Chiều: 01 viên - Sau ăn" },
  { prescription_code: "DT990101003", sort_order: 2, medicine_id_raw: "312", medicine_id: 312, name: "Omeraz",                   quantity: 20, unit: "viên", usage: "Sáng: 01 viên, Chiều: 01 viên - Trước ăn" },
  { prescription_code: "DT990101003", sort_order: 3, medicine_id_raw: "400", medicine_id: 400, name: "Piascledine 300",          quantity: 10, unit: "viên", usage: "Sáng: 01 viên - Sau ăn" },
  { prescription_code: "DT990101003", sort_order: 4, medicine_id_raw: "88",  medicine_id: 88,  name: "Diahasan 50mg",            quantity: 20, unit: "viên", usage: "Sáng: 01 viên, Chiều: 01 viên - Sau ăn" },
  { prescription_code: "DT990101003", sort_order: 5, medicine_id_raw: "600", medicine_id: 600, name: "Bó gối PJ 851",            quantity: 2,  unit: "cái",  usage: "Ngày tái khám: 02/04/2026" },

  // ── DT990101004 — P03 no phone (2 medicines: topical + oral, Group A) ────────
  // Piascledine 300, Dobutane Spray
  { prescription_code: "DT990101004", sort_order: 0, medicine_id_raw: "400", medicine_id: 400, name: "Piascledine 300",  quantity: 30, unit: "viên", usage: "Sáng: 01 viên - Sau ăn" },
  { prescription_code: "DT990101004", sort_order: 1, medicine_id_raw: "700", medicine_id: 700, name: "Dobutane Spray",   quantity: 1,  unit: "chai", usage: "Dùng 3-4 lần/ngày, mỗi lần xịt một lần lên vùng da bị đau, viêm" },

  // ── DT990101005 — P04 post_checkup (5 medicines: pain + nerve, Group D) ──────
  // Bostacet, Tavomac 40mg, Henex, Regabin, Metsal cream 50g
  { prescription_code: "DT990101005", sort_order: 0, medicine_id_raw: "800", medicine_id: 800, name: "Bostacet",         quantity: 30, unit: "viên", usage: "Sáng: 01 viên, Chiều: 01 viên - Sau ăn" },
  { prescription_code: "DT990101005", sort_order: 1, medicine_id_raw: "900", medicine_id: 900, name: "Tavomac 40mg",     quantity: 30, unit: "viên", usage: "Sáng: 01 viên, Chiều: 01 viên - Trước ăn 30 phút" },
  { prescription_code: "DT990101005", sort_order: 2, medicine_id_raw: "950", medicine_id: 950, name: "Henex",            quantity: 30, unit: "viên", usage: "Sáng: 1 viên, Chiều: 1 viên - Sau ăn" },
  { prescription_code: "DT990101005", sort_order: 3, medicine_id_raw: "300", medicine_id: 300, name: "Regabin",          quantity: 15, unit: "viên", usage: "Tối: 01 viên - Trước ngủ" },
  { prescription_code: "DT990101005", sort_order: 4, medicine_id_raw: "970", medicine_id: 970, name: "Metsal cream 50g", quantity: 1,  unit: "tuýp", usage: "Thoa chỗ đau ngày 3 lần" },

  // ── DT990101008 — P06 no exam date (2 medicines: Group A) ───────────────────
  { prescription_code: "DT990101008", sort_order: 0, medicine_id_raw: "400", medicine_id: 400, name: "Piascledine 300",  quantity: 30, unit: "viên", usage: "Sáng: 01 viên - Sau ăn" },
  { prescription_code: "DT990101008", sort_order: 1, medicine_id_raw: "700", medicine_id: 700, name: "Dobutane Spray",   quantity: 1,  unit: "chai", usage: "Dùng 3-4 lần/ngày, mỗi lần xịt một lần lên vùng da bị đau, viêm" },

  // ── DT990101010 — P07 latest (3 medicines: Group C subset) ──────────────────
  { prescription_code: "DT990101010", sort_order: 0, medicine_id_raw: "101", medicine_id: 101, name: "Mobic 7.5mg",      quantity: 20, unit: "viên", usage: "Sáng: 1 viên, Chiều: 01 viên - Sau ăn no" },
  { prescription_code: "DT990101010", sort_order: 1, medicine_id_raw: "205", medicine_id: 205, name: "Zanicidol",        quantity: 20, unit: "viên", usage: "Sáng: 01 viên, Chiều: 01 viên - Sau ăn" },
  { prescription_code: "DT990101010", sort_order: 2, medicine_id_raw: "312", medicine_id: 312, name: "Omeraz",           quantity: 20, unit: "viên", usage: "Sáng: 01 viên, Chiều: 01 viên - Trước ăn" },

  // ── DT990101011 — P08 done (1 medicine) ──────────────────────────────────────
  { prescription_code: "DT990101011", sort_order: 0, medicine_id_raw: "400", medicine_id: 400, name: "Piascledine 300",  quantity: 30, unit: "viên", usage: "Sáng: 01 viên - Sau ăn" },
] satisfies VietmisPrescriptionMedicineInsert[];

// ── Workflow seeds ────────────────────────────────────────────────────────────
// IDs follow the same prefix pattern (all-hex). Truncation: patient_id::text LIKE '01960000-5eed-%'

const DUE_NOW = new Date();   // scheduled_at in the past → runs immediately

export const WORKFLOW_SEEDS = [
  // P01: medicine_delivery due NOW (phone, 6 medicines, exam in 14d)
  {
    id:           "01960000-5eed-9001-0000-000099000001",
    patient_id:   CLIENT_IDS.P01,
    workflow:     "post_exam",
    stage:        "medicine_delivery",
    status:       "pending",
    scheduled_at: DUE_NOW,
    metadata:     { prescription_code: "DT990101002" },
  },
  // P02: return_reminder in 29d (phone only, exam in 30d → reminder 1d before)
  {
    id:           "01960000-5eed-9001-0000-000099000002",
    patient_id:   CLIENT_IDS.P02,
    workflow:     "post_exam",
    stage:        "return_reminder",
    status:       "pending",
    scheduled_at: new Date(daysFromNow(29) * 1000),
    metadata:     { prescription_code: "DT990101003" },
  },
  // P03: medicine_delivery due NOW (NO phone → skip + log)
  {
    id:           "01960000-5eed-9001-0000-000099000003",
    patient_id:   CLIENT_IDS.P03,
    workflow:     "post_exam",
    stage:        "medicine_delivery",
    status:       "pending",
    scheduled_at: DUE_NOW,
    metadata:     { prescription_code: "DT990101004" },
  },
  // P04: post_checkup in 2d (exam yesterday + 3d = 2d from now)
  {
    id:           "01960000-5eed-9001-0000-000099000004",
    patient_id:   CLIENT_IDS.P04,
    workflow:     "post_exam",
    stage:        "post_checkup",
    status:       "pending",
    scheduled_at: new Date(daysFromNow(2) * 1000),
    metadata:     { prescription_code: "DT990101005" },
  },
  // P06: medicine_delivery due NOW (no next exam date)
  {
    id:           "01960000-5eed-9001-0000-000099000006",
    patient_id:   CLIENT_IDS.P06,
    workflow:     "post_exam",
    stage:        "medicine_delivery",
    status:       "pending",
    scheduled_at: DUE_NOW,
    metadata:     { prescription_code: "DT990101008" },
  },
  // P07: return_reminder due NOW (exam tomorrow → reminder fires today)
  {
    id:           "01960000-5eed-9001-0000-000099000007",
    patient_id:   CLIENT_IDS.P07,
    workflow:     "post_exam",
    stage:        "return_reminder",
    status:       "pending",
    scheduled_at: DUE_NOW,
    metadata:     { prescription_code: "DT990101010" },
  },
  // P08: workflow DONE (historical — no active processing)
  {
    id:           "01960000-5eed-9001-0000-000099000008",
    patient_id:   CLIENT_IDS.P08,
    workflow:     "post_exam",
    stage:        "post_checkup",
    status:       "done",
    scheduled_at: new Date(daysAgo(45) * 1000),
    metadata:     { prescription_code: "DT990101011" },
  },
];
