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
  createdAt:        Date | null;    // parsed date (TIMESTAMPTZ), null if unparseable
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

// ── Medicine catalog list row (/_a1_1-117_14-drugadm_2-1.html table) ───────────

export type CrawlerMedicineListRow = {
  medicineId:    number;   // Mã thuốc — numeric ID extracted from first column
  code:          string;   // Code column (often empty)
  medName:       string;   // Tên thuốc
  unit:          string;   // Đơn vị
  sellPrice:     string;   // Giá bán — raw string e.g. "9,500"
  stock:         string;   // Tồn kho — raw string e.g. "150 Viên"
  packagingNote: string;   // Quy cách — free-text packaging note e.g. "Hộp 30 viên"
  category:      string;   // Danh mục display name
  isActive:      boolean;  // Kích hoạt checkbox
};

// ── Medicine catalog detail page (/_a1_1-117_2-1_3-1_14-drugadm_4-{id}.html) ───

export type CrawlerMedicineDetail = {
  medicineId:        number;  // from #ucDMDataManager2_Edit1_hdf_ID
  code:              string;  // Code field (often empty)
  medName:           string;  // Tên thuốc
  unit:              string;  // Đơn vị
  packagingNote:     string;  // Quy cách
  sellPrice:         string;  // Giá bán — raw string with decimals e.g. "9500.0000"
  inputPrice:        string;  // Giá nhập
  howToUse:          string;  // Cách dùng
  defaultQtyPerDay:  string;  // Số lượng mặc định /ngày
  category:          string;  // Danh mục display name from selected option
  categoryId:        string;  // Danh mục option value e.g. "12"
};

// ── Prescription detail page (/presc/{DT...}) ─────────────────────────────────
// Only fields that MUST come from the detail page (not the list).

export type CrawlerPrescriptionDetail = {
  prescriptionCode: string;
  reasonForVisit:   string;  // Lý do khám — only on detail page
  diagnosis:        string;  // Chẩn đoán
  revisitDateRaw:   string;  // Ngày tái khám (DD/MM/YYYY or empty)
  doctorName:       string;  // Bác sĩ from footer
  // createdDateRaw intentionally absent: detail page has date-only (no time),
  // so the list page value is authoritative and must not be overwritten.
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
  | "working_hours"          // WorkingHours JSON — regular weekly schedule
  | "clinic_hours_override"; // ClinicHoursOverride[] JSON — date-range closures or modified hours

// ── Settings — single notifications master switch (settings table) ──────────
// Managed in NocoDB; read inside each Zalo send-handler.
// Scheduler defaults to true when the row is missing (safe fallback on fresh install).
// Cron schedules are hardcoded in services/scheduler/scheduler.ts — redeploy to change.

export type ClinicSettingKey = "notifications_enabled";

export type ClinicSetting = {
  key_name:    ClinicSettingKey;
  enabled:     boolean;
  description: string | null;
};

// ── Working hours types ───────────────────────────────────────────────────────

// null = clinic is closed that day of week
export type DayHours = { open: string; close: string } | null;

// Regular weekly schedule — stored under `working_hours` key in clinic_config.
// Times are "HH:MM" 24-hour. UI derives slot intervals, labels, and "open now" state.
export type WorkingHours = {
  mon: DayHours;
  tue: DayHours;
  wed: DayHours;
  thu: DayHours;
  fri: DayHours;
  sat: DayHours;
  sun: DayHours;
};

// Date-range override — stored as ClinicHoursOverride[] under `clinic_hours_override`.
// Covers both full closures (Tet, public holidays) and modified hours for a date range.
//   no open/close  → clinic is fully closed for the entire range
//   open + close   → modified hours replace the regular schedule for those dates
export type ClinicHoursOverride = {
  from:         string;   // "YYYY-MM-DD" — first affected date
  to:           string;   // "YYYY-MM-DD" — last affected date (same as from for single day)
  open?:        string;   // "HH:MM" — omit when fully closed
  close?:       string;   // "HH:MM" — omit when fully closed
  reason:       string;   // shown to users, e.g. "Nghỉ lễ 30/4 - 1/5"
  description?: string;   // agent/nurse-facing note — not shown to patients
};

// ── Public API response: GET /api/v1/clinic/hours ────────────────────────────
// Shared contract between backend-api and Zalo mini app frontend.
// Frontend should validate with isClinicHoursResponse() before using.
// data shape matches miniapp ClinicConfig so the frontend can use it directly.
export type ClinicHoursResponse = {
  ok: true;
  data: {
    working_hours: WorkingHours;
    clinic_hours_override: ClinicHoursOverride[];
  };
};

// ── Vietmis Patients — vietmis_patients ───────────────────────────────────────

export type VietmisPatient = {
  id:               number;
  patient_code:     string;          // BN260225002 — unique key
  client_id:        string | null;   // FK → clients.id (UUID) — set on first sync
  full_name:        string;
  age_birth_raw:    string | null;   // "1996 (30T)" — original string
  gender_raw:       string | null;   // "Nam" | "Nữ" — original site value
  gender:           "male" | "female" | "other" | null;
  phone_raw:        string | null;   // original scraped phone
  phone_normalized: string | null;   // E.164 "+84..." — null if unparseable
  address:          string | null;
  job:              string | null;
  notes:            string | null;   // Ghi chú (multi-line)
  image_url:        string | null;   // MinIO public URL
  image_minio_key:    string | null;   // MinIO object key (for deletion/update)
  image_url_vietmis:  string | null;   // original URL from vietmis (change detection)
  created_date_raw:   string | null;   // "Ngày tạo" from patient list e.g. "25/02/2026"
  last_exam_date_raw: string | null;   // "Ngày khám gần nhất" from patient list
  first_synced_at:    Date;            // when this record was first created
  last_synced_at:     Date;            // when this record was last updated
  raw_data:           unknown;         // full CrawlerPatientProfile JSON
};

export type VietmisPatientInsert = Omit<VietmisPatient, "id" | "client_id"> & { client_id?: string | null };

export type PatientFreshnessSnapshot = {
  patientCode:      string;
  lastExamDateRaw:  string | null;
  lastDiagnosisRaw: string | null;
  fullName:         string | null;
  phoneRaw:         string | null;
  genderRaw:        string | null;
  ageBirthRaw:      string | null;
};

// ── Vietmis Prescriptions — vietmis_prescriptions ────────────────────────────

export type VietmisPrescription = {
  id:                 number;
  prescription_code:  string;         // DT260225004 — unique key
  patient_code:       string;         // FK to vietmis_patients.patient_code
  row_id:             string | null;  // data-v from list HTML (e.g. "8267")
  reason_for_visit:   string | null;  // Lý do khám — from detail page
  diagnosis:          string | null;  // Chẩn đoán
  next_exam_date_raw: string | null;  // raw "DD/MM/YYYY" from list
  next_exam_date_at:  Date | null;    // TIMESTAMPTZ — parsed from next_exam_date_raw
  doctor_name:        string | null;  // Người lập
  created_date_raw:   string | null;  // "25/02/2026 12:52" from list
  created_at:         Date | null;    // TIMESTAMPTZ — parsed from created_date_raw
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
  source_url:      string | null;          // original file URL from vietmis (change detection)
  minio_key:       string | null;          // MinIO object key (e.g. "patients/BN.../files/01-xquang.pdf")
  file_url:        string | null;          // MinIO public URL
  upload_status:   FileUploadStatus;       // "pending" → "uploaded" | "failed"
  first_synced_at: Date;
  last_synced_at:  Date;
};

export type VietmisPatientFileInsert = Omit<VietmisPatientFile, "id">;

// ── Vietmis Diagnostic Slips — vietmis_diagnostic_slips ──────────────────────

// ── Vietmis Medicines catalog ────────────────────────────────────────────────

export type VietmisMedicine = {
  id:                  number;        // BIGSERIAL
  medicine_id:         number;        // Mã thuốc — Vietmis numeric ID, natural key
  code:                string | null; // Code column (often empty)
  med_name:            string;        // Tên thuốc
  unit:                string | null; // Đơn vị
  sell_price:          number | null; // Giá bán — parsed decimal
  input_price:         number | null; // Giá nhập — parsed decimal
  stock:               string | null; // Tồn kho — raw string
  packaging_note:      string | null; // Quy cách — free-text packaging note
  how_to_use:          string | null; // Cách dùng
  default_qty_per_day: number | null; // Số lượng mặc định /ngày
  category:            string | null; // Danh mục display name
  category_id:         string | null; // Danh mục option value
  is_active:           boolean;       // Kích hoạt
  // Zalo override fields — set manually by nurses, never overwritten by crawler
  zalo_medicine_name:    string | null; // 3–36 chars (Zalo template constraint)
  zalo_how_description:  string | null; // 3–90 chars (Zalo template constraint)
  first_synced_at:     Date;
  last_synced_at:      Date;
};

export type VietmisMedicineInsert = Omit<VietmisMedicine, "id">;

export type VietmisDiagnosticSlip = {
  id:            number;
  slip_code:     string;
  patient_code:  string;
  patient_name:  string | null;
  diagnosis:     string | null;
  doctor_name:   string | null;
  created_date_raw: string | null;
  created_at:       Date | null;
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
  created_at:       Date | null;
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

// ── Clients — PRIMARY patient record ──────────────────────────────────────────
// Created on first vietmis import. vietmis_patients.client_id FKs back to this.
// Demographics (address, gender, etc.) stay in vietmis_patients — query there.
// Only the fields needed for Zalo delivery + operational state live here.
// Tags are a DERIVED CACHE from patient_workflows — source of truth is that table.

export type Client = {
  id:               string;          // UUIDv7 — generated in app code
  patient_code:     string | null;   // "BN260225002" — links to vietmis_patients
  zalo_contact_id:  number | null;   // FK → zalo_contacts.id
  full_name:        string | null;   // for Zalo message templates
  phone_normalized: string | null;   // E.164 "+84..." — required for Zalo delivery
  last_examination_date: Date | null;   // TIMESTAMPTZ — latest exam date
  next_examination_date: Date | null;   // TIMESTAMPTZ — next exam date
  last_diagnosis:   string | null;   // latest diagnosis text (from prescription/exam)
  // ── Operational state — managed by cron/zalo, NOT overwritten by vietmis sync ──
  tags:             string[];        // derived cache of patient_workflows status
  agent_notes:      string | null;   // AI agent memory / patient context
  profile_photo:    string | null;   // NocoDB attachment JSON — shape determined by upload API
  created_at:       Date;
  updated_at:       Date;
};

// id included — app generates UUIDv7 before insert
export type ClientInsert = Omit<
  Client,
  "created_at" | "updated_at" | "last_examination_date" | "next_examination_date" | "last_diagnosis"
> & {
  last_examination_date?: Date | null;
  next_examination_date?: Date | null;
  last_diagnosis?: string | null;
};

// Tag naming convention (cache of patient_workflows, not source of truth):
//   Format: '{workflow}_{stage}_{status}' — e.g. "checkin_medicine_sms_pending"
//   Tags refreshed whenever a patient_workflows row changes status.
//   Reconcile if out of sync: re-derive from patient_workflows WHERE patient_id = client.id

// ── Patient Workflows — one row per patient ───────────────────────────────────
// State is derived from patient_workflow_events. No stage/status here.

export type PatientWorkflow = {
  id:           string;   // UUIDv7
  patient_id:   string;   // FK → clients.id (unique)
  patient_code: string;   // FK-equivalent to vietmis_patients.patient_code (unique)
  created_at:   Date;
  updated_at:   Date;
};

export type PatientWorkflowInsert = Omit<PatientWorkflow, "created_at" | "updated_at">;

// ── Patient Workflow Events — append-only event log ───────────────────────────
// One event per action per prescription cycle.
// event_type is a plain string — add new types in event-schemas.ts without DB migration.

export type WorkflowEventStatus = "pending" | "running" | "done" | "failed" | "skipped";

export type PatientWorkflowEvent = {
  id:                string;              // UUIDv7
  workflow_id:       string;              // FK → patient_workflows.id
  prescription_code: string;              // groups events by visit cycle
  event_type:        string;              // 'prescription_delivery' | 'appointment_reminder' | 'post_checkup'
  status:            WorkflowEventStatus;
  scheduled_at:      Date | null;         // when to fire
  executed_at:       Date | null;         // when it actually ran
  payload:           Record<string, unknown>; // minimal timing config — see event-schemas.ts
  created_at:        Date;
};

export type PatientWorkflowEventInsert = Omit<PatientWorkflowEvent, "created_at">;

// ── Outbox Messages — transactional outbound-intent queue (System 4) ───────────
// Producers INSERT a row IN THE SAME TRANSACTION as their state change; the
// delivery worker claims it (FOR UPDATE SKIP LOCKED), sends via shared/zalo, and
// records the outcome. This table is the ONLY retry/backoff/dead-letter machinery
// in the system (single retry stack). dedup_key is stable (type:id:stage), never a
// timestamp, so a re-enqueue is a no-op. Mirrors schema.sql section 8c + ensureOutboxTable.

export type OutboxStatus = "pending" | "claimed" | "sent" | "failed" | "dead" | "skipped";
export type OutboxAggregateType = "workflow_event" | "appointment" | "admin_notify";
export type OutboxChannel = "zbs" | "oa";

/** Validated JSON payload stored in outbox_messages.payload. Discriminated by `kind`. */
export type OutboxPayload =
  | {
      kind: "template";                                    // ZBS/OA registered-template send
      recipient: { phone: string | null; zaloId: string | null };
      templateId: string;
      params: Record<string, string>;                      // already DD/MM/YYYY-formatted, non-empty
    }
  | {
      kind: "oa_text";                                     // free-text OA CS message (admin notify)
      recipient: { zaloId: string };
      text: string;
    };

export type OutboxMessage = {
  id: string;                    // UUIDv7
  dedup_key: string;
  aggregate_type: OutboxAggregateType;
  aggregate_id: string;
  channel: OutboxChannel;
  template_id: string | null;
  payload: OutboxPayload;
  status: OutboxStatus;
  attempts: number;
  next_attempt_at: Date;
  claimed_at: Date | null;
  last_error: Record<string, unknown> | null;
  created_at: Date;
  sent_at: Date | null;
};

export type OutboxEnqueue = {
  dedupKey: string;
  aggregateType: OutboxAggregateType;
  aggregateId: string;
  channel: OutboxChannel;
  templateId: string | null;
  payload: OutboxPayload;
};

// ── Scheduler Run Log — persistent record of every cron job execution ─────────

export type SchedulerRunLog = {
  id:          number;          // BIGSERIAL
  job_name:    JobName;
  started_at:  Date;
  finished_at: Date;
  ok:          boolean;
  duration_ms: number;
  summary:     Record<string, unknown> | null;  // job-specific result object
  error_msg:   string | null;
};

export type SchedulerRunLogInsert = Omit<SchedulerRunLog, "id">;

// ── Job Names — known background jobs ─────────────────────────────────────────

export type JobName =
  | "crawler-activities"
  | "crawler-patient-list"
  | "crawler-medicines"
  | "cron-sync-patients"
  | "cron-incremental-prescription-refresh"
  | "cron-daily-maintenance"
  | "cron-medicines-sync"
  | "cron-reminder-check"
  | "cron-post-exam-check"
  | "cron-admin-digest"
  | "cron-zalo-token-refresh"
  | "cron-outbox-worker"
  | "cron-outbox-reaper"
  | "cron-reconciler"
  | "cron-tags-rebuild";

// ── Log types (used by shared/logger.ts) ──────────────────────────────────────

export type LogLevel  = "info" | "warn" | "error";
export type LogSource = "crawler" | "zalo-webhook" | "cron" | "sync" | "api";

// ════════════════════════════════════════════════════════════════════════════════
// MINI APP TYPES — Zalo Mini App appointment submissions
// ════════════════════════════════════════════════════════════════════════════════

/** Response shape from GET https://graph.zalo.me/v2.0/me */
export type ZaloGraphProfile = {
  // OA-scoped user ID — equals getUserInfo().id from the Mini App SDK.
  // Unique per Zalo App; shared across all Mini Apps under the same App ID.
  // This is the correct ID to store for ZNS / ZBS OA message sends.  
  id:           string;
  name:         string;
  error:        number;   // 0 = success
  message:      string;
  is_sensitive: boolean;
  picture?: {
    data: { url: string };
  };
};

/** Response shape from GET https://graph.zalo.me/v2.0/me/info */
export type ZaloGraphPhoneResponse = {
  error: number;
  message: string;
  data?: {
    number?: string;
  };
};

/** Request body for POST /api/v1/zalo/profile */
export type MiniAppProfileRequest = {
  // One-time token from getPhoneNumber() — omit when relying on cached phone.
  phoneToken?: string;
};

/** Response body for POST /api/v1/zalo/profile */
export type MiniAppProfileResponse = {
  ok: true;
  data: {
    id:        string;
    name:      string | null;
    phone:     string | null;
    avatarUrl: string | null;
  };
};

/** Row type for miniapp_appointments table */
export type MiniAppAppointment = {
  id:               string;       // UUIDv7
  zalo_user_id:     string;       // OA-scoped user ID from getUserInfo().id — used for ZNS/ZBS sends
  zalo_name:        string | null;
  name:             string;
  phone:            string | null;
  address:          string | null;
  symptoms:         string;
  scheduled_at:     Date;         // TIMESTAMPTZ — combined appointment date + time (Vietnam +07:00)
  additional_help:  string | null;
  confirmation_id:  number;       // Daily sequential number per appointment date (1, 2, 3...) — resets each day
  created_at:       Date;
};

// confirmation_id is DB-assigned — callers never supply it
export type MiniAppAppointmentInsert = Omit<MiniAppAppointment, "created_at" | "confirmation_id">;

/** Request body for POST /api/v1/appointments */
export type MiniAppAppointmentRequest = {
  name: string;
  symptoms: string;
  scheduledAt: string;  // ISO 8601 timestamptz (e.g. 2026-04-09T16:30:00+07:00)
  phone?: string;
  address?: string;
  additionalHelp?: string;
};
