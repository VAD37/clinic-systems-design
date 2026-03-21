-- ============================================================
-- Clinic Database — Full Schema (MariaDB, idempotent)
-- Safe to run multiple times. Uses IF NOT EXISTS throughout.
-- ============================================================

CREATE TABLE IF NOT EXISTS clinic_config (
  `key`        VARCHAR(100) NOT NULL PRIMARY KEY,
  `value`      JSON         NOT NULL,
  `updated_at` DATETIME     NOT NULL DEFAULT NOW()
);

INSERT IGNORE INTO clinic_config (`key`, `value`) VALUES
  ('clinic_name',     '"Phòng Khám Cơ Xương Khớp"'),
  ('clinic_address',  '"907/9 Trần Hưng Đạo, Phường 1, Quận 5, TP.HCM"'),
  ('clinic_phone',    '"0968945045"'),
  ('clinic_admin',    '"you@example.com"'),
  ('working_hours',   '{"mon":"16:30-19:30","tue":"16:30-19:30","wed":"16:30-19:30","thu":"16:30-19:30","fri":"16:30-19:30","sat":"13:00-15:00","sun":null}'),
  ('override_closed', '[]'),
  ('db_status',       '"ok"'),
  ('schema_version',  '"1.0.0"'),
  ('welcome_message', '"Xin chào! Chào mừng đến với Phòng Khám Cơ Xương Khớp."'),
  ('zalo_greeting',   '"Xin chào! Phòng khám có thể giúp gì cho bạn?"');


-- ── Vietmis Patients ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS vietmis_patients (
  `id`                  INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `patient_code`        VARCHAR(20)  NOT NULL UNIQUE,
  `full_name`           VARCHAR(200) NOT NULL,
  `latest_diagnosis`    TEXT,
  `gender`              VARCHAR(10),
  `date_of_birth`       DATE,
  `phone`               VARCHAR(20),
  `first_visit_date`    DATE,
  `last_treatment_date` DATE,
  `raw_data`            JSON,
  `synced_at`           DATETIME     NOT NULL DEFAULT NOW()
);
ALTER TABLE vietmis_patients ADD COLUMN IF NOT EXISTS `latest_diagnosis`    TEXT;
ALTER TABLE vietmis_patients ADD COLUMN IF NOT EXISTS `gender`              VARCHAR(10);
ALTER TABLE vietmis_patients ADD COLUMN IF NOT EXISTS `date_of_birth`       DATE;
ALTER TABLE vietmis_patients ADD COLUMN IF NOT EXISTS `phone`               VARCHAR(20);
ALTER TABLE vietmis_patients ADD COLUMN IF NOT EXISTS `first_visit_date`    DATE;
ALTER TABLE vietmis_patients ADD COLUMN IF NOT EXISTS `last_treatment_date` DATE;
ALTER TABLE vietmis_patients ADD COLUMN IF NOT EXISTS `raw_data`            JSON;

CREATE INDEX IF NOT EXISTS idx_vp_code   ON vietmis_patients(`patient_code`);
CREATE INDEX IF NOT EXISTS idx_vp_phone  ON vietmis_patients(`phone`);
CREATE INDEX IF NOT EXISTS idx_vp_synced ON vietmis_patients(`synced_at`);


-- ── Vietmis Prescriptions ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS vietmis_prescriptions (
  `id`                INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `prescription_code` VARCHAR(20)  NOT NULL UNIQUE,
  `patient_code`      VARCHAR(20)  NOT NULL,
  `patient_name`      VARCHAR(200),
  `diagnosis`         TEXT,
  `next_exam_date`    DATE,
  `doctor_name`       VARCHAR(200),
  `created_date`      DATETIME,
  `raw_date_text`     VARCHAR(50),
  `raw_data`          JSON,
  `synced_at`         DATETIME     NOT NULL DEFAULT NOW()
);
ALTER TABLE vietmis_prescriptions ADD COLUMN IF NOT EXISTS `patient_name`   VARCHAR(200);
ALTER TABLE vietmis_prescriptions ADD COLUMN IF NOT EXISTS `diagnosis`      TEXT;
ALTER TABLE vietmis_prescriptions ADD COLUMN IF NOT EXISTS `next_exam_date` DATE;
ALTER TABLE vietmis_prescriptions ADD COLUMN IF NOT EXISTS `doctor_name`    VARCHAR(200);
ALTER TABLE vietmis_prescriptions ADD COLUMN IF NOT EXISTS `raw_date_text`  VARCHAR(50);
ALTER TABLE vietmis_prescriptions ADD COLUMN IF NOT EXISTS `raw_data`       JSON;

CREATE INDEX IF NOT EXISTS idx_presc_code    ON vietmis_prescriptions(`prescription_code`);
CREATE INDEX IF NOT EXISTS idx_presc_patient ON vietmis_prescriptions(`patient_code`);
CREATE INDEX IF NOT EXISTS idx_presc_date    ON vietmis_prescriptions(`created_date`);


-- ── Vietmis Diagnostic Slips ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS vietmis_diagnostic_slips (
  `id`           INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `slip_code`    VARCHAR(20)  NOT NULL UNIQUE,
  `patient_code` VARCHAR(20)  NOT NULL,
  `patient_name` VARCHAR(200),
  `diagnosis`    TEXT,
  `doctor_name`  VARCHAR(200),
  `created_date` DATETIME,
  `raw_date_text`VARCHAR(50),
  `raw_data`     JSON,
  `synced_at`    DATETIME     NOT NULL DEFAULT NOW()
);
ALTER TABLE vietmis_diagnostic_slips ADD COLUMN IF NOT EXISTS `patient_name`  VARCHAR(200);
ALTER TABLE vietmis_diagnostic_slips ADD COLUMN IF NOT EXISTS `diagnosis`     TEXT;
ALTER TABLE vietmis_diagnostic_slips ADD COLUMN IF NOT EXISTS `doctor_name`   VARCHAR(200);
ALTER TABLE vietmis_diagnostic_slips ADD COLUMN IF NOT EXISTS `raw_date_text` VARCHAR(50);
ALTER TABLE vietmis_diagnostic_slips ADD COLUMN IF NOT EXISTS `raw_data`      JSON;

CREATE INDEX IF NOT EXISTS idx_diag_code    ON vietmis_diagnostic_slips(`slip_code`);
CREATE INDEX IF NOT EXISTS idx_diag_patient ON vietmis_diagnostic_slips(`patient_code`);


-- ── Vietmis Invoices ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS vietmis_invoices (
  `id`           INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `invoice_code` VARCHAR(20)  NOT NULL UNIQUE,
  `patient_code` VARCHAR(20)  NOT NULL,
  `patient_name` VARCHAR(200),
  `total_amount` DECIMAL(12,0),
  `doctor_name`  VARCHAR(200),
  `created_date` DATETIME,
  `raw_date_text`VARCHAR(50),
  `raw_data`     JSON,
  `synced_at`    DATETIME     NOT NULL DEFAULT NOW()
);
ALTER TABLE vietmis_invoices ADD COLUMN IF NOT EXISTS `patient_name`  VARCHAR(200);
ALTER TABLE vietmis_invoices ADD COLUMN IF NOT EXISTS `total_amount`  DECIMAL(12,0);
ALTER TABLE vietmis_invoices ADD COLUMN IF NOT EXISTS `doctor_name`   VARCHAR(200);
ALTER TABLE vietmis_invoices ADD COLUMN IF NOT EXISTS `raw_date_text` VARCHAR(50);
ALTER TABLE vietmis_invoices ADD COLUMN IF NOT EXISTS `raw_data`      JSON;

CREATE INDEX IF NOT EXISTS idx_inv_code    ON vietmis_invoices(`invoice_code`);
CREATE INDEX IF NOT EXISTS idx_inv_patient ON vietmis_invoices(`patient_code`);


-- ── Zalo Contacts ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS zalo_contacts (
  `id`           INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `zalo_id`      VARCHAR(100) UNIQUE,
  `phone`        VARCHAR(20),
  `display_name` VARCHAR(200),
  `avatar_url`   TEXT,
  `raw_data`     JSON,
  `synced_at`    DATETIME     NOT NULL DEFAULT NOW()
);
ALTER TABLE zalo_contacts ADD COLUMN IF NOT EXISTS `display_name` VARCHAR(200);
ALTER TABLE zalo_contacts ADD COLUMN IF NOT EXISTS `avatar_url`   TEXT;
ALTER TABLE zalo_contacts ADD COLUMN IF NOT EXISTS `raw_data`     JSON;

CREATE INDEX IF NOT EXISTS idx_zalo_phone ON zalo_contacts(`phone`);
CREATE INDEX IF NOT EXISTS idx_zalo_id    ON zalo_contacts(`zalo_id`);


-- ── Clients ──────────────────────────────────────────────────────────────────
-- One row per real-world patient. Links vietmis + zalo data together.
-- Doctor works entirely in this table via NocoDB.
-- phone is the primary join key between sources.
CREATE TABLE IF NOT EXISTS clients (
  `id`                 INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `vietmis_patient_id` INT          REFERENCES vietmis_patients(`id`) ON DELETE SET NULL,
  `zalo_contact_id`    INT          REFERENCES zalo_contacts(`id`)     ON DELETE SET NULL,
  `phone`              VARCHAR(20),
  `full_name`          VARCHAR(200),
  `tags`               JSON,                          -- ['vip','follow-up','send-zalo-reminder']
  `notes`              TEXT,
  `extra_info`         JSON,
  `next_appointment`   DATETIME,
  `reminder_at`        DATETIME,
  `reminder_note`      TEXT,
  `status`             VARCHAR(20)  NOT NULL DEFAULT 'active', -- 'active'|'inactive'|'archived'
  `created_at`         DATETIME     NOT NULL DEFAULT NOW(),
  `updated_at`         DATETIME     NOT NULL DEFAULT NOW() ON UPDATE NOW()
);
ALTER TABLE clients ADD COLUMN IF NOT EXISTS `vietmis_patient_id` INT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS `zalo_contact_id`    INT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS `tags`               JSON;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS `notes`              TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS `extra_info`         JSON;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS `next_appointment`   DATETIME;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS `reminder_at`        DATETIME;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS `reminder_note`      TEXT;

CREATE INDEX IF NOT EXISTS idx_clients_phone    ON clients(`phone`);
CREATE INDEX IF NOT EXISTS idx_clients_appt     ON clients(`next_appointment`);
CREATE INDEX IF NOT EXISTS idx_clients_reminder ON clients(`reminder_at`);
CREATE INDEX IF NOT EXISTS idx_clients_vietmis  ON clients(`vietmis_patient_id`);
CREATE INDEX IF NOT EXISTS idx_clients_zalo     ON clients(`zalo_contact_id`);
CREATE INDEX IF NOT EXISTS idx_clients_status   ON clients(`status`);


-- ── Zalo Messages ────────────────────────────────────────────────────────────
-- Rolling window: keep only last 10 messages per zalo_contact.
-- direction: 'in' = patient sent, 'out' = clinic sent
CREATE TABLE IF NOT EXISTS zalo_messages (
  `id`              INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `zalo_contact_id` INT          REFERENCES zalo_contacts(`id`) ON DELETE CASCADE,
  `zalo_id`         VARCHAR(100),                -- denormalized for fast lookup
  `direction`       VARCHAR(5)   NOT NULL,       -- 'in' | 'out'
  `message_type`    VARCHAR(20)  NOT NULL DEFAULT 'text', -- 'text'|'image'|'file'
  `content`         TEXT,
  `raw_data`        JSON,
  `sent_at`         DATETIME     NOT NULL DEFAULT NOW()
);
ALTER TABLE zalo_messages ADD COLUMN IF NOT EXISTS `content`  TEXT;
ALTER TABLE zalo_messages ADD COLUMN IF NOT EXISTS `raw_data` JSON;

CREATE INDEX IF NOT EXISTS idx_msg_contact ON zalo_messages(`zalo_contact_id`);
CREATE INDEX IF NOT EXISTS idx_msg_sent    ON zalo_messages(`sent_at`);
CREATE INDEX IF NOT EXISTS idx_msg_zalo_id ON zalo_messages(`zalo_id`);


-- ── Client Operations ────────────────────────────────────────────────────────
-- Tag-based action queue. Backend reads pending rows and executes them.
-- e.g. tag='send-zalo-reminder' → backend sends Zalo message → marks done.
CREATE TABLE IF NOT EXISTS client_operations (
  `id`          INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `client_id`   INT          NOT NULL REFERENCES clients(`id`) ON DELETE CASCADE,
  `tag`         VARCHAR(100) NOT NULL,
  `action`      VARCHAR(100) NOT NULL,
  `status`      VARCHAR(20)  NOT NULL DEFAULT 'pending',
  `payload`     JSON,
  `result`      JSON,
  `created_at`  DATETIME     NOT NULL DEFAULT NOW(),
  `executed_at` DATETIME
);
ALTER TABLE client_operations ADD COLUMN IF NOT EXISTS `payload`     JSON;
ALTER TABLE client_operations ADD COLUMN IF NOT EXISTS `result`      JSON;
ALTER TABLE client_operations ADD COLUMN IF NOT EXISTS `executed_at` DATETIME;

CREATE INDEX IF NOT EXISTS idx_ops_client  ON client_operations(`client_id`);
CREATE INDEX IF NOT EXISTS idx_ops_status  ON client_operations(`status`);
CREATE INDEX IF NOT EXISTS idx_ops_created ON client_operations(`created_at`);


-- ── Operation Logs ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS operation_logs (
  `id`          INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `level`       VARCHAR(10)  NOT NULL,
  `source`      VARCHAR(100) NOT NULL,
  `operation`   VARCHAR(200),
  `message`     TEXT         NOT NULL,
  `details`     JSON,
  `error_stack` TEXT,
  `created_at`  DATETIME     NOT NULL DEFAULT NOW()
);
ALTER TABLE operation_logs ADD COLUMN IF NOT EXISTS `operation`   VARCHAR(200);
ALTER TABLE operation_logs ADD COLUMN IF NOT EXISTS `details`     JSON;
ALTER TABLE operation_logs ADD COLUMN IF NOT EXISTS `error_stack` TEXT;

CREATE INDEX IF NOT EXISTS idx_logs_level   ON operation_logs(`level`);
CREATE INDEX IF NOT EXISTS idx_logs_source  ON operation_logs(`source`);
CREATE INDEX IF NOT EXISTS idx_logs_created ON operation_logs(`created_at`);


-- ── Job Status ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS job_status (
  `job_name`    VARCHAR(100) NOT NULL PRIMARY KEY,
  `last_run_at` DATETIME     NOT NULL DEFAULT NOW(),
  `last_status` VARCHAR(20)  NOT NULL DEFAULT 'ok',
  `last_result` JSON,
  `updated_at`  DATETIME     NOT NULL DEFAULT NOW() ON UPDATE NOW()
);
ALTER TABLE job_status ADD COLUMN IF NOT EXISTS `last_result` JSON;

INSERT IGNORE INTO job_status (`job_name`, `last_status`) VALUES
  ('crawler-activities',       'skipped'),
  ('crawler-patient-list',     'skipped'),
  ('cron-zalo-reminders',      'skipped'),
  ('cron-appointment-summary', 'skipped'),
  ('cron-message-cleanup',     'skipped');


-- ── Views ────────────────────────────────────────────────────────────────────

CREATE OR REPLACE VIEW v_today_schedule AS
SELECT
  c.id,
  c.full_name,
  c.phone,
  c.tags,
  c.next_appointment,
  c.notes,
  c.reminder_note,
  vp.latest_diagnosis,
  vp.patient_code
FROM clients c
LEFT JOIN vietmis_patients vp ON c.vietmis_patient_id = vp.id
WHERE DATE(c.next_appointment) = CURDATE()
  AND c.status = 'active'
ORDER BY c.next_appointment;

CREATE OR REPLACE VIEW v_reminders AS
SELECT
  c.id,
  c.full_name,
  c.phone,
  c.tags,
  c.reminder_at,
  c.reminder_note,
  c.next_appointment,
  zc.zalo_id
FROM clients c
LEFT JOIN zalo_contacts zc ON c.zalo_contact_id = zc.id
WHERE c.reminder_at IS NOT NULL
  AND c.reminder_at >= NOW()
  AND c.status = 'active'
ORDER BY c.reminder_at;

CREATE OR REPLACE VIEW v_recent_errors AS
SELECT
  id,
  source,
  operation,
  message,
  created_at
FROM operation_logs
WHERE `level` = 'error'
  AND created_at >= NOW() - INTERVAL 7 DAY
ORDER BY created_at DESC;
