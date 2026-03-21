-- ============================================================
-- Clinic Database — Full Schema
-- Runs automatically on first Postgres container start only.
-- All statements use IF NOT EXISTS — safe to inspect manually.
-- ============================================================

-- ── 1. Clinic Config (key-value) ─────────────────────────────────────────────
-- Flexible config store. Value is JSONB so any shape can be stored.
-- Add new keys at runtime without migrations.
--
-- Intended keys:
--   working_hours    {"mon":"16:30-19:30","tue":"16:30-19:30",...,"sat":"13:00-15:00","sun":null}
--   override_closed  [{"date":"2026-04-30","reason":"Nghỉ lễ"}]
--   clinic_name      "Phòng Khám Cơ Xương Khớp"
--   clinic_address   "907/9 Trần Hưng Đạo, P.1, Q.5, TP.HCM"
--   clinic_phone     "0968945045"
--   clinic_admin     "you@example.com"
CREATE TABLE IF NOT EXISTS clinic_config (
  key        VARCHAR(100) PRIMARY KEY,
  value      JSONB        NOT NULL,
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Seed default clinic information
INSERT INTO clinic_config (key, value) VALUES
  ('clinic_name',     '"Phòng Khám Cơ Xương Khớp"'),
  ('clinic_address',  '"907/9 Trần Hưng Đạo, Phường 1, Quận 5, TP.HCM"'),
  ('clinic_phone',    '"0968945045"'),
  ('clinic_admin',    '"you@example.com"'),
  ('working_hours',   '{"mon":"16:30-19:30","tue":"16:30-19:30","wed":"16:30-19:30","thu":"16:30-19:30","fri":"16:30-19:30","sat":"13:00-15:00","sun":null}'),
  ('override_closed', '[]'),
  ('db_status',       '"ok"'),
  ('schema_version',  '"1.0.0"'),
  ('welcome_message', '"Xin chào! Chào mừng đến với Phòng Khám Cơ Xương Khớp."'),
  ('zalo_greeting',   '"Xin chào! Phòng khám có thể giúp gì cho bạn?"')
ON CONFLICT (key) DO NOTHING;


-- ── 2. Vietmis Patients ───────────────────────────────────────────────────────
-- Synced from vietmis crawler. Structure fixed to vietmis export format.
-- patient_code = Mã bệnh nhân (e.g. BN260318002)
CREATE TABLE IF NOT EXISTS vietmis_patients (
  id                 SERIAL       PRIMARY KEY,
  patient_code       VARCHAR(20)  UNIQUE NOT NULL,  -- BN260318002
  full_name          VARCHAR(200) NOT NULL,          -- Tên bệnh nhân
  latest_diagnosis   TEXT,                           -- Chẩn đoán mới nhất
  gender             VARCHAR(10),                    -- 'male' | 'female'
  date_of_birth      DATE,                           -- used for age calculation
  phone              VARCHAR(20),
  first_visit_date   DATE,                           -- Ngày tạo hồ sơ
  last_treatment_date DATE,                          -- Ngày điều trị gần nhất
  raw_data           JSONB,                          -- full vietmis record dump
  synced_at          TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vp_code   ON vietmis_patients(patient_code);
CREATE INDEX IF NOT EXISTS idx_vp_phone  ON vietmis_patients(phone);
CREATE INDEX IF NOT EXISTS idx_vp_synced ON vietmis_patients(synced_at DESC);


-- ── 3. Vietmis Prescriptions — Đơn thuốc ─────────────────────────────────────
-- Synced from vietmis activity tab t=1.
-- prescription_code = Mã đơn thuốc (e.g. DT260318003)
CREATE TABLE IF NOT EXISTS vietmis_prescriptions (
  id                  SERIAL       PRIMARY KEY,
  prescription_code   VARCHAR(20)  UNIQUE NOT NULL,  -- DT260318003 (Mã đơn thuốc)
  patient_code        VARCHAR(20)  NOT NULL,          -- BN... (Bệnh nhân ID)
  patient_name        VARCHAR(200),                   -- Bệnh nhân name (parsed)
  diagnosis           TEXT,                           -- Chẩn đoán
  next_exam_date      DATE,                           -- Ngày tái khám
  doctor_name         VARCHAR(200),                   -- Người lập
  created_date        TIMESTAMPTZ,                    -- Ngày tạo
  raw_date_text       VARCHAR(50),                    -- original vietmis text e.g. "hôm qua 17:54"
  raw_data            JSONB,
  synced_at           TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_presc_code    ON vietmis_prescriptions(prescription_code);
CREATE INDEX IF NOT EXISTS idx_presc_patient ON vietmis_prescriptions(patient_code);
CREATE INDEX IF NOT EXISTS idx_presc_date    ON vietmis_prescriptions(created_date DESC);


-- ── 4. Vietmis Diagnostic Slips — Phiếu CĐ CLS ───────────────────────────────
-- Synced from vietmis activity tab t=2.
CREATE TABLE IF NOT EXISTS vietmis_diagnostic_slips (
  id            SERIAL       PRIMARY KEY,
  slip_code     VARCHAR(20)  UNIQUE NOT NULL,
  patient_code  VARCHAR(20)  NOT NULL,
  patient_name  VARCHAR(200),
  diagnosis     TEXT,
  doctor_name   VARCHAR(200),
  created_date  TIMESTAMPTZ,
  raw_date_text VARCHAR(50),
  raw_data      JSONB,
  synced_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_diag_code    ON vietmis_diagnostic_slips(slip_code);
CREATE INDEX IF NOT EXISTS idx_diag_patient ON vietmis_diagnostic_slips(patient_code);


-- ── 5. Vietmis Invoices — Hóa đơn ────────────────────────────────────────────
-- Synced from vietmis activity tab t=3.
CREATE TABLE IF NOT EXISTS vietmis_invoices (
  id            SERIAL       PRIMARY KEY,
  invoice_code  VARCHAR(20)  UNIQUE NOT NULL,
  patient_code  VARCHAR(20)  NOT NULL,
  patient_name  VARCHAR(200),
  total_amount  NUMERIC(12,0),                -- VND, no decimals
  doctor_name   VARCHAR(200),
  created_date  TIMESTAMPTZ,
  raw_date_text VARCHAR(50),
  raw_data      JSONB,
  synced_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_inv_code    ON vietmis_invoices(invoice_code);
CREATE INDEX IF NOT EXISTS idx_inv_patient ON vietmis_invoices(patient_code);


-- ── 6. Zalo Contacts ──────────────────────────────────────────────────────────
-- Synced from Zalo OA webhook. Phone is the best-guess join key to clients.
CREATE TABLE IF NOT EXISTS zalo_contacts (
  id           SERIAL       PRIMARY KEY,
  zalo_id      VARCHAR(100) UNIQUE,
  phone        VARCHAR(20),
  display_name VARCHAR(200),
  avatar_url   TEXT,
  raw_data     JSONB,
  synced_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_zalo_phone ON zalo_contacts(phone);
CREATE INDEX IF NOT EXISTS idx_zalo_id    ON zalo_contacts(zalo_id);


-- ── 7. Clients — Main Doctor Table ───────────────────────────────────────────
-- One row per real-world patient. Links vietmis + zalo data together.
-- Doctor works entirely in this table via NocoDB.
-- phone is the primary join key between sources.
CREATE TABLE IF NOT EXISTS clients (
  id                   SERIAL       PRIMARY KEY,

  -- source links (null = not yet matched)
  vietmis_patient_id   INT          REFERENCES vietmis_patients(id) ON DELETE SET NULL,
  zalo_contact_id      INT          REFERENCES zalo_contacts(id)     ON DELETE SET NULL,

  -- identity (best-guess merged from sources)
  phone                VARCHAR(20),
  full_name            VARCHAR(200),

  -- doctor working fields
  tags                 TEXT[]       NOT NULL DEFAULT '{}',
  -- tag examples: 'vip', 'follow-up', 'send-zalo-reminder', 'diabetes', 'post-op'
  notes                TEXT,
  extra_info           JSONB        NOT NULL DEFAULT '{}',

  -- scheduling
  next_appointment     TIMESTAMPTZ,
  reminder_at          TIMESTAMPTZ,
  reminder_note        TEXT,

  status               VARCHAR(20)  NOT NULL DEFAULT 'active',
  -- 'active' | 'inactive' | 'archived'

  created_at           TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_clients_phone      ON clients(phone);
CREATE INDEX IF NOT EXISTS idx_clients_tags       ON clients USING GIN(tags);
CREATE INDEX IF NOT EXISTS idx_clients_appt       ON clients(next_appointment);
CREATE INDEX IF NOT EXISTS idx_clients_reminder   ON clients(reminder_at);
CREATE INDEX IF NOT EXISTS idx_clients_vietmis    ON clients(vietmis_patient_id);
CREATE INDEX IF NOT EXISTS idx_clients_zalo       ON clients(zalo_contact_id);
CREATE INDEX IF NOT EXISTS idx_clients_status     ON clients(status);


-- ── 8. Zalo Messages ─────────────────────────────────────────────────────────
-- Rolling window: keep only last 10 messages per zalo_contact.
-- Cleanup job runs daily and deletes beyond the window.
-- direction: 'in' = patient sent, 'out' = clinic sent
CREATE TABLE IF NOT EXISTS zalo_messages (
  id               SERIAL       PRIMARY KEY,
  zalo_contact_id  INT          REFERENCES zalo_contacts(id) ON DELETE CASCADE,
  zalo_id          VARCHAR(100),                -- denormalized for fast lookup
  direction        VARCHAR(5)   NOT NULL,       -- 'in' | 'out'
  message_type     VARCHAR(20)  NOT NULL DEFAULT 'text',  -- 'text' | 'image' | 'file'
  content          TEXT,
  raw_data         JSONB,
  sent_at          TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_msg_contact ON zalo_messages(zalo_contact_id);
CREATE INDEX IF NOT EXISTS idx_msg_sent    ON zalo_messages(sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_msg_zalo_id ON zalo_messages(zalo_id);


-- ── 9. Client Operations ──────────────────────────────────────────────────────
-- Tag-based action queue. Backend reads pending rows and executes them.
-- e.g. tag='send-zalo-reminder' → backend sends Zalo message → marks done.
CREATE TABLE IF NOT EXISTS client_operations (
  id          SERIAL       PRIMARY KEY,
  client_id   INT          NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  tag         VARCHAR(100) NOT NULL,   -- which tag triggered this
  action      VARCHAR(100) NOT NULL,   -- 'send_zalo_reminder' | 'flag_review' | etc.
  status      VARCHAR(20)  NOT NULL DEFAULT 'pending',
  -- 'pending' | 'running' | 'done' | 'failed'
  payload     JSONB        NOT NULL DEFAULT '{}',
  result      JSONB,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  executed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ops_client  ON client_operations(client_id);
CREATE INDEX IF NOT EXISTS idx_ops_status  ON client_operations(status);
CREATE INDEX IF NOT EXISTS idx_ops_created ON client_operations(created_at DESC);


-- ── 10. Operation Logs ────────────────────────────────────────────────────────
-- General log for all backend processes: crawler, cron, webhook, etc.
-- Not a debug dump — intentional structured log of meaningful events.
CREATE TABLE IF NOT EXISTS operation_logs (
  id          SERIAL       PRIMARY KEY,
  level       VARCHAR(10)  NOT NULL,    -- 'info' | 'warn' | 'error'
  source      VARCHAR(100) NOT NULL,    -- 'crawler' | 'zalo-webhook' | 'cron' | 'sync'
  operation   VARCHAR(200),             -- specific operation name e.g. 'sync-activities'
  message     TEXT         NOT NULL,
  details     JSONB,                    -- structured context (record counts, IDs, etc.)
  error_stack TEXT,                     -- stack trace for errors only
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_logs_level   ON operation_logs(level);
CREATE INDEX IF NOT EXISTS idx_logs_source  ON operation_logs(source);
CREATE INDEX IF NOT EXISTS idx_logs_created ON operation_logs(created_at DESC);


-- ── 11. Job Status ────────────────────────────────────────────────────────────
-- Tracks last run time and result per named job.
-- Upserted by each job on completion. Single source of truth for "when did X last run?"
CREATE TABLE IF NOT EXISTS job_status (
  job_name    VARCHAR(100) PRIMARY KEY,
  last_run_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
  last_status VARCHAR(20)  NOT NULL DEFAULT 'ok',  -- 'ok' | 'error' | 'skipped'
  last_result JSONB,       -- e.g. {"synced":12,"skipped":0,"errors":0}
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Seed known jobs so NocoDB shows them even before first run
INSERT INTO job_status (job_name, last_status, last_result) VALUES
  ('crawler-activities',       'skipped', null),
  ('crawler-patient-list',     'skipped', null),
  ('cron-zalo-reminders',      'skipped', null),
  ('cron-appointment-summary', 'skipped', null),
  ('cron-message-cleanup',     'skipped', null)
ON CONFLICT (job_name) DO NOTHING;


-- ── Views (NocoDB shows these as read-only virtual tables) ───────────────────

-- Today's schedule — doctor opens this daily, no manual filter needed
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
WHERE c.next_appointment::date = CURRENT_DATE
  AND c.status = 'active'
ORDER BY c.next_appointment;

-- Pending reminders — backend polls this to trigger Zalo messages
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
  AND c.reminder_at >= now()
  AND c.status = 'active'
ORDER BY c.reminder_at;

-- Recent errors — quick health check view for admin
CREATE OR REPLACE VIEW v_recent_errors AS
SELECT
  id,
  source,
  operation,
  message,
  created_at
FROM operation_logs
WHERE level = 'error'
  AND created_at >= now() - INTERVAL '7 days'
ORDER BY created_at DESC;
