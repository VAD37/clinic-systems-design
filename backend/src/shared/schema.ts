/**
 * Database schema types — mirrors infra/db/init.sql exactly.
 * Keep these in sync manually when the SQL schema changes.
 * No ORM: plain TypeScript types for query results and inserts.
 */

// ── Clinic Config ─────────────────────────────────────────────────────────────

export type ClinicConfig = {
  key:        string;
  value:      unknown;  // JSONB — cast to specific type at call site
  updated_at: Date;
};

// Known config keys for type safety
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

// ── Vietmis Patients ──────────────────────────────────────────────────────────
// Mã bệnh nhân: BN260318002

export type VietmisPatient = {
  id:                   number;
  patient_code:         string;         // BN260318002
  full_name:            string;
  latest_diagnosis:     string | null;  // Chẩn đoán mới nhất
  gender:               "male" | "female" | null;
  date_of_birth:        Date   | null;
  phone:                string | null;
  first_visit_date:     Date   | null;  // Ngày tạo hồ sơ
  last_treatment_date:  Date   | null;  // Ngày điều trị gần nhất
  raw_data:             unknown;
  synced_at:            Date;
};

export type VietmisPatientInsert = Omit<VietmisPatient, "id">;

// ── Vietmis Prescriptions — Đơn thuốc ────────────────────────────────────────
// Mã đơn thuốc: DT260318003

export type VietmisPrescription = {
  id:                 number;
  prescription_code:  string;         // DT260318003
  patient_code:       string;         // BN... (Bệnh nhân ID)
  patient_name:       string | null;  // Bệnh nhân name
  diagnosis:          string | null;  // Chẩn đoán
  next_exam_date:     Date   | null;  // Ngày tái khám
  doctor_name:        string | null;  // Người lập
  created_date:       Date   | null;  // Ngày tạo
  raw_date_text:      string | null;  // e.g. "hôm qua 17:54"
  raw_data:           unknown;
  synced_at:          Date;
};

export type VietmisPrescriptionInsert = Omit<VietmisPrescription, "id">;

// ── Vietmis Diagnostic Slips — Phiếu CĐ CLS ──────────────────────────────────

export type VietmisDiagnosticSlip = {
  id:            number;
  slip_code:     string;
  patient_code:  string;
  patient_name:  string | null;
  diagnosis:     string | null;
  doctor_name:   string | null;
  created_date:  Date   | null;
  raw_date_text: string | null;
  raw_data:      unknown;
  synced_at:     Date;
};

export type VietmisDiagnosticSlipInsert = Omit<VietmisDiagnosticSlip, "id">;

// ── Vietmis Invoices — Hóa đơn ───────────────────────────────────────────────

export type VietmisInvoice = {
  id:            number;
  invoice_code:  string;
  patient_code:  string;
  patient_name:  string | null;
  total_amount:  number | null;  // VND
  doctor_name:   string | null;
  created_date:  Date   | null;
  raw_date_text: string | null;
  raw_data:      unknown;
  synced_at:     Date;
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
// Rolling window — max 10 per contact. Cleanup cron trims daily.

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

// Known job names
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
