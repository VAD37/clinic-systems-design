/**
 * schema.ts — Single source of truth for all types in the clinic-backend monorepo.
 *
 * Two categories:
 *   Crawler* types  — raw scraped data, never written to DB directly.
 *   DB types        — mirror SQL column structure exactly.
 *
 * Data flow:
 *   page.evaluate() → CrawlerType → transform() → DBInsertType → pg.Pool query
 */

// ════════════════════════════════════════════════════════════════════════════════
// CRAWLER TYPES — raw data from vietmis.vn pages
// ════════════════════════════════════════════════════════════════════════════════

// ── Shared quality issue marker ───────────────────────────────────────────────

export type DataQualityIssue = {
  field:     string;
  issue:     string;    // "truncated:200" | "stripped_null_bytes" | "injection_chars_detected"
  original?: string;    // first 80 chars of original value before sanitization
};

// ── Patient reference (embedded in prescription list rows) ────────────────────
// From HTML: <b>Test tên ()!@</b> &nbsp; − Mã: BN260225002<br>(Nam - 103)

export type CrawlerPatientRef = {
  name:        string;  // text inside <b>…</b>
  patientCode: string;  // BN260225002
  genderRaw:   string;  // "Nam" | "Nữ" | ""
  ageRaw:      string;  // "103" (age as raw string — may be absent or corrupt)
};

// ── Prescription list row (one row from /_a1_1-117_14-presc_2-1.html) ─────────

export type CrawlerPrescriptionListRow = {
  rowId:            string;  // data-v on <tr>, e.g. "8267"
  prescriptionCode: string;  // DT260225004
  patient:          CrawlerPatientRef;
  diagnosis:        string;
  revisitDateRaw:   string;  // "DD/MM/YYYY" or ""
  doctorName:       string;
  createdDateRaw:   string;  // "25/02/2026 12:52"
  createdAtUnix:    number | null;  // parsed unix timestamp (seconds), null if unparseable
};

// ── Medicine item (one row in a prescription's drug table) ────────────────────

export type CrawlerMedicineItem = {
  medicineIdRaw: string;        // raw "mã thuốc" string from the site
  medicineId:    number | null; // parsed uint, null if not a clean integer
  name:          string;
  quantity:      number | null; // uint
  unit:          string;
  usage:         string;
};

// ── Prescription detail page (/presc/{DT...}) ─────────────────────────────────
// Only fields that MUST come from the detail page (not the list).

export type CrawlerPrescriptionDetail = {
  prescriptionCode: string;
  reasonForVisit:   string;  // Lý do khám — only on detail page
  diagnosis:        string;  // Chẩn đoán
  medicines:        CrawlerMedicineItem[];
};

// ── Patient file attachment (File liên quan table on patient profile) ──────────

export type CrawlerFileAttachment = {
  date:         string;  // raw date string from table
  title:        string;
  group:        string;
  note:         string;
  downloadPath: string;  // /Pages/Download.aspx?f=<token>&open=1
  fileType:     string;  // "pdf" | "doc" | "jpg" | etc. (from data-e attribute)
};

// ── Exam history row (Lịch sử khám bệnh table on patient profile) ─────────────

export type CrawlerExamRow = {
  date:           string;  // raw "DD/MM/YYYY"
  prescriptionId: string;  // DT...
  diagnosis:      string;
  note:           string;
  revisitDate:    string;
};

// ── Full patient profile (/patient/{BN...}) ───────────────────────────────────

export type CrawlerPatientProfile = {
  patientCode:     string;
  name:            string;
  ageBirthRaw:     string;        // "1996 (30T)" — original scraped string
  genderRaw:       string;        // "Nam" | "Nữ" | ""
  phoneRaw:        string;        // original scraped phone number
  phoneNormalized: string | null; // E.164 e.g. "+84900000000", null if unparseable
  address:         string;
  job:             string;
  notes:           string;        // Ghi chú — free-form textarea
  imageUrl:        string;        // absolute URL on vietmis, "" if none
  attachedFiles:   CrawlerFileAttachment[];
  exams:           CrawlerExamRow[];
  qualityIssues:   DataQualityIssue[];
  createdDateRaw:   string;       // "Ngày tạo" from patient list e.g. "25/02/2026", "" if unknown
  lastExamDateRaw:  string;       // "Ngày khám gần nhất" from patient list, "" if none
};

// ════════════════════════════════════════════════════════════════════════════════
// DB TYPES — mirror SQL column structure exactly
// ════════════════════════════════════════════════════════════════════════════════

// ── Clinic Config ─────────────────────────────────────────────────────────────

export type ClinicConfig = {
  key:        string;
  value:      unknown;  // JSONB — cast to specific type at call site
  updated_at: Date;
};

export type ClinicConfigKey =
  | "clinic_name"
  | "clinic_address"
  | "clinic_phone"
  | "clinic_admin"
  | "working_hours"
  | "override_closed";

export type WorkingHours = {
  mon: string | null;  // "16:30-19:30" or null = closed
  tue: string | null;
  wed: string | null;
  thu: string | null;
  fri: string | null;
  sat: string | null;
  sun: string | null;
};

export type OverrideClosedEntry = {
  date:   string;  // "YYYY-MM-DD"
  reason: string;
};

// ── Vietmis Patients — vietmis_patients ───────────────────────────────────────

export type VietmisPatient = {
  id:               number;
  patient_code:     string;          // BN260225002 — unique key
  full_name:        string;
  age_birth_raw:    string | null;   // "1996 (30T)" — original string
  gender_raw:       string | null;   // "Nam" | "Nữ" — original site value
  gender:           "male" | "female" | null;
  phone_raw:        string | null;   // original scraped phone
  phone_normalized: string | null;   // E.164 "+84..." — null if unparseable
  address:          string | null;
  job:              string | null;
  notes:            string | null;   // Ghi chú (multi-line)
  image_url:        string | null;   // MinIO public URL
  image_minio_key:    string | null;   // MinIO object key (for deletion/update)
  created_date_raw:   string | null;   // "Ngày tạo" from patient list e.g. "25/02/2026"
  last_exam_date_raw: string | null;   // "Ngày khám gần nhất" from patient list
  first_synced_at:    Date;            // when this record was first created
  last_synced_at:     Date;            // when this record was last updated
  raw_data:           unknown;         // full CrawlerPatientProfile JSON
};

export type VietmisPatientInsert = Omit<VietmisPatient, "id">;

// ── Vietmis Prescriptions — vietmis_prescriptions ────────────────────────────

export type VietmisPrescription = {
  id:                 number;
  prescription_code:  string;         // DT260225004 — unique key
  patient_code:       string;         // FK to vietmis_patients.patient_code
  row_id:             string | null;  // data-v from list HTML (e.g. "8267")
  reason_for_visit:   string | null;  // Lý do khám — from detail page
  diagnosis:          string | null;  // Chẩn đoán
  next_exam_date_raw: string | null;  // raw "DD/MM/YYYY" from list
  next_exam_date:     number | null;  // unix_timestamp (BIGINT seconds)
  doctor_name:        string | null;  // Người lập
  created_date_raw:   string | null;  // "25/02/2026 12:52" from list
  created_at_unix:    number | null;  // unix_timestamp (BIGINT seconds)
  first_synced_at:    Date;
  last_synced_at:     Date;
  raw_data:           unknown;        // CrawlerPrescriptionListRow + detail merged JSON
};

export type VietmisPrescriptionInsert = Omit<VietmisPrescription, "id">;

// ── Vietmis Prescription Medicines — vietmis_prescription_medicines ───────────

export type VietmisPrescriptionMedicine = {
  id:               number;
  prescription_code: string;         // FK to vietmis_prescriptions.prescription_code
  sort_order:       number;          // row position in prescription (0-based)
  medicine_id_raw:  string | null;   // raw "mã thuốc" string
  medicine_id:      number | null;   // parsed uint, null if not a clean integer
  name:             string;
  quantity:         number | null;   // uint
  unit:             string | null;
  usage:            string | null;
};

export type VietmisPrescriptionMedicineInsert = Omit<VietmisPrescriptionMedicine, "id">;

// ── Vietmis Patient Files — vietmis_patient_files ─────────────────────────────

export type FileUploadStatus = "pending" | "uploaded" | "failed";

export type VietmisPatientFile = {
  id:              number;
  patient_code:    string;                 // FK to vietmis_patients.patient_code
  file_date_raw:   string | null;          // raw date from file table
  title:           string | null;
  file_group:      string | null;          // Nhóm
  note:            string | null;
  file_type:       string | null;          // "pdf" | "doc" | "jpg" | etc.
  minio_key:       string | null;          // MinIO object key (e.g. "patients/BN.../files/01-xquang.pdf")
  file_url:        string | null;          // MinIO public URL
  upload_status:   FileUploadStatus;       // "pending" → "uploaded" | "failed"
  first_synced_at: Date;
  last_synced_at:  Date;
};

export type VietmisPatientFileInsert = Omit<VietmisPatientFile, "id">;

// ── Vietmis Diagnostic Slips — vietmis_diagnostic_slips ──────────────────────

export type VietmisDiagnosticSlip = {
  id:            number;
  slip_code:     string;
  patient_code:  string;
  patient_name:  string | null;
  diagnosis:     string | null;
  doctor_name:   string | null;
  created_date_raw: string | null;
  created_at_unix:  number | null;
  raw_data:      unknown;
  first_synced_at: Date;
  last_synced_at:  Date;
};

export type VietmisDiagnosticSlipInsert = Omit<VietmisDiagnosticSlip, "id">;

// ── Vietmis Invoices — vietmis_invoices ──────────────────────────────────────

export type VietmisInvoice = {
  id:              number;
  invoice_code:    string;
  patient_code:    string;
  patient_name:    string | null;
  total_amount:    number | null;   // VND, uint
  doctor_name:     string | null;
  created_date_raw: string | null;
  created_at_unix:  number | null;
  raw_data:        unknown;
  first_synced_at: Date;
  last_synced_at:  Date;
};

export type VietmisInvoiceInsert = Omit<VietmisInvoice, "id">;

// ── Zalo Contacts ─────────────────────────────────────────────────────────────

export type ZaloContact = {
  id:           number;
  zalo_id:      string | null;
  phone:        string | null;
  display_name: string | null;
  avatar_url:   string | null;
  raw_data:     unknown;
  synced_at:    Date;
};

export type ZaloContactInsert = Omit<ZaloContact, "id">;

// ── Zalo Messages ─────────────────────────────────────────────────────────────

export type MessageDirection = "in" | "out";
export type MessageType      = "text" | "image" | "file";

export type ZaloMessage = {
  id:              number;
  zalo_contact_id: number | null;
  zalo_id:         string | null;
  direction:       MessageDirection;
  message_type:    MessageType;
  content:         string | null;
  raw_data:        unknown;
  sent_at:         Date;
};

export type ZaloMessageInsert = Omit<ZaloMessage, "id">;

// ── Clients — Main Doctor Table ───────────────────────────────────────────────

export type ClientStatus = "active" | "inactive" | "archived";

export type Client = {
  id:                   number;
  vietmis_patient_id:   number | null;
  zalo_contact_id:      number | null;
  phone:                string | null;
  full_name:            string | null;
  tags:                 string[];
  notes:                string | null;
  extra_info:           Record<string, unknown>;
  next_appointment:     Date   | null;
  reminder_at:          Date   | null;
  reminder_note:        string | null;
  status:               ClientStatus;
  created_at:           Date;
  updated_at:           Date;
};

export type ClientInsert = Omit<Client, "id" | "created_at" | "updated_at">;

// ── Client Operations ─────────────────────────────────────────────────────────

export type OperationStatus = "pending" | "running" | "done" | "failed";

export type ClientOperation = {
  id:          number;
  client_id:   number;
  tag:         string;
  action:      string;
  status:      OperationStatus;
  payload:     Record<string, unknown>;
  result:      unknown;
  created_at:  Date;
  executed_at: Date | null;
};

export type ClientOperationInsert = Omit<ClientOperation, "id" | "created_at" | "executed_at" | "result">;

// ── Operation Logs ────────────────────────────────────────────────────────────

export type LogLevel  = "info" | "warn" | "error";
export type LogSource = "crawler" | "zalo-webhook" | "cron" | "sync" | "api";

export type OperationLog = {
  id:          number;
  level:       LogLevel;
  source:      LogSource;
  operation:   string | null;
  message:     string;
  details:     unknown;
  error_stack: string | null;
  created_at:  Date;
};

export type OperationLogInsert = Omit<OperationLog, "id" | "created_at">;

// ── Job Status ────────────────────────────────────────────────────────────────

export type JobStatusValue = "ok" | "error" | "skipped";

export type JobStatus = {
  job_name:    string;
  last_run_at: Date;
  last_status: JobStatusValue;
  last_result: unknown;
  updated_at:  Date;
};

export type JobName =
  | "crawler-activities"
  | "crawler-patient-list"
  | "cron-zalo-reminders"
  | "cron-appointment-summary";

// ── View types (read-only) ────────────────────────────────────────────────────

export type TodayScheduleRow = {
  id:               number;
  full_name:        string | null;
  phone:            string | null;
  tags:             string[];
  next_appointment: Date   | null;
  notes:            string | null;
  reminder_note:    string | null;
  latest_diagnosis: string | null;
  patient_code:     string | null;
};

export type ReminderRow = {
  id:               number;
  full_name:        string | null;
  phone:            string | null;
  tags:             string[];
  reminder_at:      Date   | null;
  reminder_note:    string | null;
  next_appointment: Date   | null;
  zalo_id:          string | null;
};
