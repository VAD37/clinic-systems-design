-- ============================================================
-- Clinic Database Schema
-- Version: 0.13.0
--
-- All statements use IF NOT EXISTS / ON CONFLICT — safe to run multiple times.
-- Run via: npm run db:init (from backend/) or make db-init (from root)
-- Default seed data lives in backend/src/db/seed.ts — not in this file.
-- ============================================================

-- ── 1. Clinic Config (key-value) ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS clinic_config (
  key        VARCHAR(100) PRIMARY KEY,
  value      TEXT         NOT NULL,
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- ── 1b. Settings (boolean feature toggles) ───────────────────────────────────
-- Replaces the per-job `enabled` field that used to live inside clinic_config JSON objects.
-- Agents and nurses toggle jobs here; scheduler reads enabled on every tick.

CREATE TABLE IF NOT EXISTS settings (
  key_name    TEXT         PRIMARY KEY,
  enabled     BOOLEAN      NOT NULL DEFAULT true,
  description TEXT,
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- ── 2. Clients ────────────────────────────────────────────────────────────────
-- PRIMARY patient record. Created first; vietmis_patients FKs back to this table.
-- Operational state (tags, agent_notes) managed by cron/zalo — never overwritten by vietmis sync.
-- Tags are a DERIVED CACHE from patient_workflows. Source of truth is patient_workflows.
-- zalo_contact_id FK constraint is added after zalo_contacts is created (section 6).

CREATE TABLE IF NOT EXISTS clients (
  id               UUID         PRIMARY KEY,           -- UUIDv7, generated in app code
  patient_code     TEXT         UNIQUE,                -- "BN260225002" — links to vietmis world
  zalo_contact_id  BIGINT,                             -- FK to zalo_contacts.id (added in section 6)
  full_name        TEXT,
  phone_normalized TEXT,                               -- E.164 "+84..." — required for Zalo delivery
  last_examination_date TIMESTAMPTZ,                    -- latest exam date
  next_examination_date TIMESTAMPTZ,                    -- next exam date
  last_diagnosis   TEXT,                               -- latest diagnosis for quick triage
  profile_photo    TEXT,                               -- NocoDB attachment JSON for patient profile image
  -- Operational state — managed by cron/zalo, NOT touched by vietmis sync
  tags             TEXT[]       NOT NULL DEFAULT '{}', -- derived cache of patient_workflows status
  agent_notes      TEXT,                               -- AI agent memo memory for this patient
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Existing deployments: add/convert exam date columns.
-- ADD COLUMN IF NOT EXISTS: no-op if column already exists (fresh DB already has TIMESTAMPTZ from CREATE TABLE).
-- ALTER COLUMN TYPE: converts TEXT → TIMESTAMPTZ for databases that used the old TEXT column type.
--   If the column is already TIMESTAMPTZ this is a safe no-op cast.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS last_examination_date TIMESTAMPTZ;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS next_examination_date TIMESTAMPTZ;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS last_diagnosis TEXT;
ALTER TABLE clients ALTER COLUMN last_examination_date TYPE TIMESTAMPTZ USING last_examination_date::timestamptz;
ALTER TABLE clients ALTER COLUMN next_examination_date TYPE TIMESTAMPTZ USING next_examination_date::timestamptz;

-- ── 3. Vietmis Patients ───────────────────────────────────────────────────────
-- Raw patient profiles scraped from /patient/{BN...} pages.
-- Upsert key: patient_code (e.g. BN260225002)
-- Images stored in MinIO; image_url is the public MinIO URL.
-- image_url_vietmis is the original vietmis URL — used for change detection on refresh.

CREATE TABLE IF NOT EXISTS vietmis_patients (
  id                 BIGSERIAL    PRIMARY KEY,
  patient_code       TEXT         NOT NULL UNIQUE,             -- BN260225002
  client_id          UUID         REFERENCES clients(id) ON DELETE SET NULL,
  full_name          TEXT         NOT NULL DEFAULT '',
  age_birth_raw      TEXT,                                     -- "1996 (30T)" original string
  gender_raw         TEXT,                                     -- "Nam" | "Nữ"
  gender             TEXT         CHECK (gender IN ('male', 'female', 'other')),
  phone_raw          TEXT,                                     -- original scraped phone
  phone_normalized   TEXT,                                     -- E.164 "+84900000000"
  address            TEXT,
  job                TEXT,
  notes              TEXT,                                     -- Ghi chú (multi-line)
  image_url          TEXT,                                     -- MinIO public URL
  image_minio_key    TEXT,                                     -- MinIO object key
  image_url_vietmis  TEXT,                                     -- original vietmis URL (change detection)
  created_date_raw   TEXT,                                     -- "Ngày tạo" from patient list e.g. "25/02/2026"
  last_exam_date_raw TEXT,                                     -- "Ngày khám gần nhất" from patient list
  first_synced_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  last_synced_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  raw_data           JSONB                                     -- full CrawlerPatientProfile
);

-- One vietmis_patient ↔ one client (NULL = not yet linked, allowed multiple times)
CREATE UNIQUE INDEX IF NOT EXISTS vp_client_id_unique_idx ON vietmis_patients (client_id)
  WHERE client_id IS NOT NULL;

-- ── 4. Vietmis Prescriptions ─────────────────────────────────────────────────
-- One row per prescription (DT...) from the list page + detail page merge.
-- list page  → row_id, diagnosis, revisit_date, doctor_name, created_date
-- detail page → reason_for_visit, diagnosis (authoritative), medicines (separate table)

CREATE TABLE IF NOT EXISTS vietmis_prescriptions (
  id                   BIGSERIAL   PRIMARY KEY,
  prescription_code    TEXT        NOT NULL UNIQUE,            -- DT260225004
  patient_code         TEXT        NOT NULL,                   -- readable business key
  vietmis_patient_id   BIGINT      REFERENCES vietmis_patients(id) ON DELETE CASCADE,
  row_id               TEXT,                                   -- data-v from list HTML ("8267")
  reason_for_visit     TEXT,                                   -- Lý do khám (detail page only)
  diagnosis            TEXT,                                   -- Chẩn đoán
  next_exam_date_raw   TEXT,                                   -- raw "DD/MM/YYYY"
  next_exam_date_at    TIMESTAMPTZ,                            -- parsed next exam date
  doctor_name          TEXT,                                   -- Người lập
  created_date_raw     TEXT,                                   -- "25/02/2026 12:52"
  created_at           TIMESTAMPTZ,                            -- parsed creation date
  first_synced_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_synced_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_data             JSONB                                   -- merged list + detail JSON
);

CREATE INDEX IF NOT EXISTS vpresc_patient_id_idx ON vietmis_prescriptions (vietmis_patient_id)
  WHERE vietmis_patient_id IS NOT NULL;

-- Existing deployments: rename BIGINT unix columns to TIMESTAMPTZ.
-- ADD COLUMN IF NOT EXISTS is safe on both fresh and upgraded databases.
-- v_clients_clinical (deprecated, removed in v0.10.0) referenced the old columns;
-- drop it so the DROP COLUMN below succeeds on upgraded databases.
-- DROP COLUMN IF EXISTS automatically drops any index on the old column;
-- CREATE INDEX IF NOT EXISTS then (re)creates the index on the new column.
DROP VIEW IF EXISTS v_clients_clinical;
ALTER TABLE vietmis_prescriptions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ;
ALTER TABLE vietmis_prescriptions ADD COLUMN IF NOT EXISTS next_exam_date_at TIMESTAMPTZ;
ALTER TABLE vietmis_prescriptions DROP COLUMN IF EXISTS created_at_unix;
ALTER TABLE vietmis_prescriptions DROP COLUMN IF EXISTS next_exam_date;

-- Latest-prescription lookup index for v_clients_clinical (one newest row per patient_code)
CREATE INDEX IF NOT EXISTS vpresc_patient_latest_idx
  ON vietmis_prescriptions (patient_code, created_at DESC NULLS LAST, id DESC);

-- ── 5. Vietmis Prescription Medicines ────────────────────────────────────────
-- One row per medicine line in a prescription.
-- Upsert key: (prescription_code, sort_order)

CREATE TABLE IF NOT EXISTS vietmis_prescription_medicines (
  id                     BIGSERIAL   PRIMARY KEY,
  prescription_code      TEXT        NOT NULL,                 -- readable business key
  vietmis_prescription_id BIGINT     REFERENCES vietmis_prescriptions(id) ON DELETE CASCADE,
  sort_order             INTEGER     NOT NULL,                 -- 0-based row position
  medicine_id_raw        TEXT,                                 -- raw "mã thuốc" string
  medicine_id            INTEGER,                              -- parsed uint, NULL if not parseable
  name                   TEXT        NOT NULL DEFAULT '',
  quantity               INTEGER,                             -- parsed uint
  unit                   TEXT,
  usage                  TEXT,
  UNIQUE (prescription_code, sort_order)
);

CREATE INDEX IF NOT EXISTS vpm_prescription_id_idx ON vietmis_prescription_medicines (vietmis_prescription_id)
  WHERE vietmis_prescription_id IS NOT NULL;

-- ── 6. Vietmis Patient Files ──────────────────────────────────────────────────
-- One row per attached file on a patient profile (File liên quan table).
-- Upsert key: (patient_code, title, file_date_raw) — combination must be unique enough.
-- source_url is the original vietmis file URL — used for change detection on refresh.
-- upload_status tracks the two-phase MinIO upload workflow.

CREATE TABLE IF NOT EXISTS vietmis_patient_files (
  id                 BIGSERIAL   PRIMARY KEY,
  patient_code       TEXT        NOT NULL,                     -- readable business key
  vietmis_patient_id BIGINT      REFERENCES vietmis_patients(id) ON DELETE CASCADE,
  file_date_raw      TEXT,                                     -- raw date string from file table
  title              TEXT,
  file_group         TEXT,                                     -- Nhóm
  note               TEXT,
  file_type          TEXT,                                     -- "pdf" | "doc" | "jpg" | etc.
  source_url         TEXT,                                     -- original vietmis file URL (change detection)
  minio_key          TEXT,                                     -- MinIO object key
  file_url           TEXT,                                     -- MinIO public URL
  upload_status      TEXT        NOT NULL DEFAULT 'pending'
                     CHECK (upload_status IN ('pending', 'uploaded', 'failed')),
  first_synced_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_synced_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (patient_code, title, file_date_raw)
);

CREATE INDEX IF NOT EXISTS vpf_patient_id_idx ON vietmis_patient_files (vietmis_patient_id)
  WHERE vietmis_patient_id IS NOT NULL;

-- ── 7. Zalo Contacts ──────────────────────────────────────────────────────────
-- One row per Zalo user we have interacted with.
-- Linked to clients via clients.zalo_contact_id → zalo_contacts.id.

CREATE TABLE IF NOT EXISTS zalo_contacts (
  id           BIGSERIAL    PRIMARY KEY,
  zalo_id      TEXT         NOT NULL UNIQUE,   -- Zalo user_id string (from OA API)
  phone        TEXT,                           -- E.164 "+84..."
  display_name TEXT,
  avatar_url   TEXT,
  raw_data     JSONB,
  synced_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Wire clients.zalo_contact_id FK now that zalo_contacts exists
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_clients_zalo_contact'
  ) THEN
    ALTER TABLE clients
      ADD CONSTRAINT fk_clients_zalo_contact
      FOREIGN KEY (zalo_contact_id) REFERENCES zalo_contacts(id) ON DELETE SET NULL;
  END IF;
END
$$;

-- ── 7b. Zalo Messages ─────────────────────────────────────────────────────────
-- One row per inbound or outbound Zalo message.
-- direction='out' rows are written by shared/zalo/send.ts before returning.

CREATE TABLE IF NOT EXISTS zalo_messages (
  id              BIGSERIAL    PRIMARY KEY,
  zalo_contact_id BIGINT       REFERENCES zalo_contacts(id) ON DELETE SET NULL,
  zalo_id         TEXT,                          -- Zalo message_id string
  direction       TEXT         NOT NULL CHECK (direction IN ('in', 'out')),
  message_type    TEXT         NOT NULL CHECK (message_type IN ('text', 'image', 'file', 'template')),
  content         TEXT,
  raw_data        JSONB,
  sent_at         TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS zm_contact_id_idx  ON zalo_messages (zalo_contact_id);
CREATE INDEX IF NOT EXISTS zm_direction_idx   ON zalo_messages (direction, sent_at);

-- ── 8. Patient Workflows ───────────────────────────────────────────────────────
-- One row per patient. Source of truth for workflow identity.
-- State is derived by querying patient_workflow_events.

CREATE TABLE IF NOT EXISTS patient_workflows (
  id           UUID         PRIMARY KEY,           -- UUIDv7, generated in app code
  patient_id   UUID         NOT NULL UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
  patient_code TEXT         NOT NULL UNIQUE,       -- FK-equivalent to vietmis_patients.patient_code
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS pw_patient_code_idx ON patient_workflows (patient_code);

-- ── 8b. Patient Workflow Events ────────────────────────────────────────────────
-- Append-only event log. One event per action per prescription cycle.
-- event_type is plain TEXT (not PG enum) — add new types without migration.
-- Unique constraint prevents duplicate events per cycle.

CREATE TABLE IF NOT EXISTS patient_workflow_events (
  id               UUID         PRIMARY KEY,           -- UUIDv7
  workflow_id      UUID         NOT NULL REFERENCES patient_workflows(id) ON DELETE CASCADE,
  prescription_code TEXT         NOT NULL,              -- groups events by visit cycle
  event_type       TEXT         NOT NULL,              -- 'prescription_delivery' | 'appointment_reminder' | 'post_checkup'
  status           TEXT         NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped')),
  scheduled_at     TIMESTAMPTZ,                        -- when to fire (NULL = immediately)
  executed_at      TIMESTAMPTZ,                        -- when it actually ran
  payload          JSONB        NOT NULL DEFAULT '{}', -- minimal timing config only
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (workflow_id, prescription_code, event_type)  -- one per type per cycle
);

CREATE INDEX IF NOT EXISTS pwe_workflow_id_idx    ON patient_workflow_events (workflow_id);
CREATE INDEX IF NOT EXISTS pwe_status_sched_idx   ON patient_workflow_events (status, scheduled_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS pwe_type_status_idx    ON patient_workflow_events (event_type, status);

-- ── 9. Activity cursor key ───────────────────────────────────────────────────
-- Seed data (clinic_config defaults + settings toggles) lives in backend/src/db/seed.ts.
-- Only the poll cursor is omitted from that file because its value changes at runtime.

-- ── 10. v_clients_clinical — DEPRECATED, removed in v0.10.0 ─────────────────
-- Dropped above in the migration guard (DROP VIEW IF EXISTS v_clients_clinical).

-- ── 11. Gender enum: 'unknown' → 'other' (v0.9.3) ────────────────────────────
-- Migrate existing rows and update CHECK constraint to include 'other'.

DO $$
BEGIN
  UPDATE vietmis_patients SET gender = 'other' WHERE gender = 'unknown';

  ALTER TABLE vietmis_patients DROP CONSTRAINT IF EXISTS vietmis_patients_gender_check;
  ALTER TABLE vietmis_patients
    ADD CONSTRAINT vietmis_patients_gender_check
    CHECK (gender IN ('male', 'female', 'other'));
EXCEPTION WHEN OTHERS THEN NULL;
END
$$;

-- ── 12. Scheduler Run Log (v0.11.0) ──────────────────────────────────────────
-- Persistent record of every cron job execution: timing, outcome, and summary.
-- Used for startup recovery (detect stale jobs on server restart) and operational visibility.

CREATE TABLE IF NOT EXISTS scheduler_run_log (
  id           BIGSERIAL    PRIMARY KEY,
  job_name     TEXT         NOT NULL,
  started_at   TIMESTAMPTZ  NOT NULL,
  finished_at  TIMESTAMPTZ  NOT NULL,
  ok           BOOLEAN      NOT NULL,
  duration_ms  INTEGER      NOT NULL,
  summary      JSONB,                    -- job-specific result object (e.g. IncrementalPrescriptionRefreshSummary)
  error_msg    TEXT                      -- populated on failure
);

-- Fast lookup: "when did job X last run?" used by startup recovery
CREATE INDEX IF NOT EXISTS srl_job_started_idx
  ON scheduler_run_log (job_name, started_at DESC);

-- ── Vietmis Medicines catalog \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500

CREATE TABLE IF NOT EXISTS vietmis_medicines (
  id                  BIGSERIAL    PRIMARY KEY,
  medicine_id         INTEGER      NOT NULL UNIQUE,   -- Mã thuốc: Vietmis numeric ID
  code                TEXT,                            -- Code column (often empty)
  med_name            TEXT         NOT NULL DEFAULT '',
  unit                TEXT,                            -- Đơn vị
  sell_price          NUMERIC(12,4),                   -- Giá bán
  input_price         NUMERIC(12,4),                   -- Giá nhập
  stock               TEXT,                            -- Tồn kho — raw string e.g. "150 Viên"
  packaging_note      TEXT,                            -- Quy cách — free-text packaging note
  how_to_use          TEXT,                            -- Cách dùng
  default_qty_per_day INTEGER,                         -- Số lượng mặc định /ngày
  category            TEXT,                            -- Danh mục display name
  category_id         TEXT,                            -- Danh mục option value
  is_active           BOOLEAN      NOT NULL DEFAULT true,
  -- Zalo override fields: set manually by nurses, NEVER overwritten by crawler
  zalo_medicine_name  TEXT
    CHECK (zalo_medicine_name IS NULL
           OR (char_length(zalo_medicine_name) >= 3 AND char_length(zalo_medicine_name) <= 36)),
  zalo_how_description TEXT
    CHECK (zalo_how_description IS NULL
           OR (char_length(zalo_how_description) >= 3 AND char_length(zalo_how_description) <= 90)),
  first_synced_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  last_synced_at      TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- ── Version bump \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500

INSERT INTO clinic_config (key, value) VALUES ('schema_version', '0.13.0')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();

-- ── 13. Mini App Appointments (v0.14.0) ──────────────────────────────────────
-- Appointment requests submitted from the Zalo Mini App.
-- zalo_user_id is verified server-side against Zalo Open API before insert.

CREATE TABLE IF NOT EXISTS miniapp_appointments (
  id               UUID         PRIMARY KEY,
  zalo_user_id     TEXT         NOT NULL,
  zalo_name        TEXT,
  name             TEXT         NOT NULL,
  phone            TEXT,
  address          TEXT,
  symptoms         TEXT         NOT NULL,
  scheduled_at     TIMESTAMPTZ  NOT NULL,   -- combined appointment date + time (Vietnam +07:00)
  additional_help  TEXT,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS miniapp_appt_user_idx
  ON miniapp_appointments (zalo_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS miniapp_appt_scheduled_idx
  ON miniapp_appointments (scheduled_at);

INSERT INTO clinic_config (key, value) VALUES ('schema_version', '0.14.0')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();

-- ── 13b. Merge appointment_date + appointment_time → scheduled_at (v0.15.0) ──
-- Existing deployments: add scheduled_at, populate from old columns, drop split columns.
-- Fresh DBs already have scheduled_at from CREATE TABLE above — all ALTER ops are no-ops.

ALTER TABLE miniapp_appointments ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;
UPDATE miniapp_appointments
  SET scheduled_at = (appointment_date::text || 'T' || appointment_time || ':00+07:00')::timestamptz
  WHERE scheduled_at IS NULL;
ALTER TABLE miniapp_appointments ALTER COLUMN scheduled_at SET NOT NULL;
ALTER TABLE miniapp_appointments DROP COLUMN IF EXISTS appointment_date;
ALTER TABLE miniapp_appointments DROP COLUMN IF EXISTS appointment_time;
CREATE INDEX IF NOT EXISTS miniapp_appt_scheduled_idx ON miniapp_appointments (scheduled_at);

INSERT INTO clinic_config (key, value) VALUES ('schema_version', '0.15.0')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();

-- ── 14. miniapp_appointments: confirmation_id + per-user-per-day upsert (v0.16.0) ─
-- confirmation_id: daily sequential integer (1, 2, 3...) per appointment date.
-- Resets each calendar day (Vietnam timezone, Asia/Ho_Chi_Minh).
-- Unique index on (zalo_user_id, appt_date_vn) turns same-day rebooking into a
-- upsert — all fields update but confirmation_id is preserved from the original row.

ALTER TABLE miniapp_appointments
  ADD COLUMN IF NOT EXISTS confirmation_id INTEGER NOT NULL DEFAULT 0;

-- Backfill existing rows: assign sequential numbers ordered by created_at within each day
UPDATE miniapp_appointments a
SET confirmation_id = sub.rn
FROM (
  SELECT id,
    ROW_NUMBER() OVER (
      PARTITION BY (scheduled_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
      ORDER BY created_at
    ) AS rn
  FROM miniapp_appointments
) sub
WHERE a.id = sub.id AND a.confirmation_id = 0;

CREATE UNIQUE INDEX IF NOT EXISTS miniapp_appt_user_day_idx
  ON miniapp_appointments (zalo_user_id, (scheduled_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);

INSERT INTO clinic_config (key, value) VALUES ('schema_version', '0.16.0')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();

-- ── 15. Prescription notification toggle (v0.17.0) ───────────────────────────
INSERT INTO settings (key_name, enabled, description)
VALUES (
  'workflow_prescription_notification_enabled',
  true,
  'Send Zalo notification immediately when a new prescription is detected by cron'
)
ON CONFLICT (key_name) DO NOTHING;

INSERT INTO settings (key_name, enabled, description)
VALUES (
  'zalo_mock_enabled',
  false,
  'Redirect all Zalo sends to hardcoded test account (0900000000 / 570713080226194464) — disable before production launch'
)
ON CONFLICT (key_name) DO NOTHING;

INSERT INTO clinic_config (key, value) VALUES ('schema_version', '0.17.0')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
