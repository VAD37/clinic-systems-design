-- ============================================================
-- Clinic Database Schema
-- Version: 0.2.0
--
-- All statements use IF NOT EXISTS / ON CONFLICT — safe to run multiple times.
-- Run via: npm run db:init (from backend/) or make db-init (from root)
-- ============================================================

-- ── 1. Clinic Config (key-value) ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS clinic_config (
  key        VARCHAR(100) PRIMARY KEY,
  value      JSONB        NOT NULL,
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);

INSERT INTO clinic_config (key, value) VALUES
  ('clinic_name',    '"Phòng Khám Cơ Xương Khớp"'),
  ('clinic_phone',   '"0968945045"'),
  ('db_status',      '"ok"'),
  ('schema_version', '"0.2.0"')
ON CONFLICT (key) DO NOTHING;

-- ── 2. Vietmis Patients ───────────────────────────────────────────────────────
-- Raw patient profiles scraped from /patient/{BN...} pages.
-- Upsert key: patient_code (e.g. BN260225002)
-- Images stored in MinIO; image_url is the public URL.

CREATE TABLE IF NOT EXISTS vietmis_patients (
  id                 BIGSERIAL    PRIMARY KEY,
  patient_code       TEXT         NOT NULL UNIQUE,       -- BN260225002
  full_name          TEXT         NOT NULL DEFAULT '',
  age_birth_raw      TEXT,                               -- "1996 (30T)" original string
  gender_raw         TEXT,                               -- "Nam" | "Nữ"
  gender             TEXT         CHECK (gender IN ('male', 'female')),
  phone_raw          TEXT,                               -- original scraped phone
  phone_normalized   TEXT,                               -- E.164 "+84900000000"
  address            TEXT,
  job                TEXT,
  notes              TEXT,                               -- Ghi chú (multi-line)
  image_url          TEXT,                               -- MinIO public URL
  image_minio_key    TEXT,                               -- MinIO object key
  created_date_raw   TEXT,                               -- "Ngày tạo" from patient list e.g. "25/02/2026"
  last_exam_date_raw TEXT,                               -- "Ngày khám gần nhất" from patient list
  first_synced_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  last_synced_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  raw_data           JSONB                               -- full CrawlerPatientProfile
);

-- Add date columns to existing tables (safe if already present)
ALTER TABLE vietmis_patients ADD COLUMN IF NOT EXISTS created_date_raw   TEXT;
ALTER TABLE vietmis_patients ADD COLUMN IF NOT EXISTS last_exam_date_raw TEXT;

-- ── 3. Vietmis Prescriptions ─────────────────────────────────────────────────
-- One row per prescription (DT...) from the list page + detail page merge.
-- list page  → row_id, diagnosis, revisit_date, doctor_name, created_date
-- detail page → reason_for_visit, diagnosis (authoritative), medicines (separate table)

CREATE TABLE IF NOT EXISTS vietmis_prescriptions (
  id                  BIGSERIAL   PRIMARY KEY,
  prescription_code   TEXT        NOT NULL UNIQUE,     -- DT260225004
  patient_code        TEXT        NOT NULL,            -- FK → vietmis_patients.patient_code
  row_id              TEXT,                            -- data-v from list HTML ("8267")
  reason_for_visit    TEXT,                            -- Lý do khám (detail page only)
  diagnosis           TEXT,                            -- Chẩn đoán
  next_exam_date_raw  TEXT,                            -- raw "DD/MM/YYYY"
  next_exam_date      BIGINT,                          -- unix_timestamp (seconds)
  doctor_name         TEXT,                            -- Người lập
  created_date_raw    TEXT,                            -- "25/02/2026 12:52"
  created_at_unix     BIGINT,                          -- unix_timestamp (seconds)
  first_synced_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_synced_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_data            JSONB                            -- merged list + detail JSON
);

-- ── 4. Vietmis Prescription Medicines ────────────────────────────────────────
-- One row per medicine line in a prescription.
-- Upsert key: (prescription_code, sort_order)

CREATE TABLE IF NOT EXISTS vietmis_prescription_medicines (
  id                BIGSERIAL   PRIMARY KEY,
  prescription_code TEXT        NOT NULL,              -- FK → vietmis_prescriptions
  sort_order        INTEGER     NOT NULL,              -- 0-based row position
  medicine_id_raw   TEXT,                              -- raw "mã thuốc" string
  medicine_id       INTEGER,                           -- parsed uint, NULL if not parseable
  name              TEXT        NOT NULL DEFAULT '',
  quantity          INTEGER,                           -- parsed uint
  unit              TEXT,
  usage             TEXT,
  UNIQUE (prescription_code, sort_order)
);

-- ── 5. Vietmis Patient Files ──────────────────────────────────────────────────
-- One row per attached file on a patient profile (File liên quan table).
-- Upsert key: (patient_code, title, file_date_raw) — combination must be unique enough.
-- upload_status tracks the two-phase MinIO upload workflow.

CREATE TABLE IF NOT EXISTS vietmis_patient_files (
  id              BIGSERIAL   PRIMARY KEY,
  patient_code    TEXT        NOT NULL,                -- FK → vietmis_patients.patient_code
  file_date_raw   TEXT,                               -- raw date string from file table
  title           TEXT,
  file_group      TEXT,                               -- Nhóm
  note            TEXT,
  file_type       TEXT,                               -- "pdf" | "doc" | "jpg" | etc.
  minio_key       TEXT,                               -- MinIO object key
  file_url        TEXT,                               -- MinIO public URL
  upload_status   TEXT        NOT NULL DEFAULT 'pending'
                  CHECK (upload_status IN ('pending', 'uploaded', 'failed')),
  first_synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_synced_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (patient_code, title, file_date_raw)
);

-- ── Schema migrations (idempotent ADD COLUMN) ─────────────────────────────────

ALTER TABLE vietmis_patients
  ADD COLUMN IF NOT EXISTS created_date_raw   TEXT,   -- "Ngày tạo" from patient list HTML
  ADD COLUMN IF NOT EXISTS last_exam_date_raw TEXT;   -- "Ngày khám gần nhất" from patient list HTML

-- ── 6. Clients ────────────────────────────────────────────────────────────────
-- App-level patient/client table. Demographics sourced from vietmis.
-- Operational state (tags, agent_notes) is managed by cron/zalo — never overwritten by vietmis sync.

CREATE TABLE IF NOT EXISTS clients (
  id                       UUID         PRIMARY KEY,           -- UUIDv7, generated in app code
  vietmis_patient_id       BIGINT       REFERENCES vietmis_patients(id),
  zalo_contact_id          BIGINT,                             -- future FK to zalo_contacts
  full_name                TEXT,
  birth_year               INTEGER,
  gender                   TEXT         CHECK (gender IN ('male', 'female', 'unknown')),
  phone_normalized         TEXT,                               -- E.164 "+84..."
  address                  TEXT,
  job                      TEXT,
  profile_image_url        TEXT,                               -- MinIO public URL
  latest_prescription_code TEXT,                               -- most recent DT... code
  next_appointment         TIMESTAMPTZ,                        -- from vietmis
  -- Operational state — managed by cron/zalo, NOT touched by vietmis sync
  tags                     TEXT[]       NOT NULL DEFAULT '{}', -- e.g. ["zalo_reminder_done","needs_followup"]
  agent_notes              TEXT,                               -- AI agent memory for this patient
  created_at               TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS clients_vietmis_idx
  ON clients (vietmis_patient_id) WHERE vietmis_patient_id IS NOT NULL;

-- ── 7. Client Operation Runs ──────────────────────────────────────────────────
-- One row per pipeline execution (Zalo send, reminder, etc.).
-- No UNIQUE constraint — multiple concurrent runs on same patient are valid.
-- stages_done is append-only: each stage completion appends an OperationStageEntry object.

CREATE TABLE IF NOT EXISTS client_operation_runs (
  id             UUID         PRIMARY KEY,            -- UUIDv7, generated in app code
  client_id      UUID         NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  operation_code TEXT         NOT NULL,               -- "zalo-prescription-send", "zalo-reminder"
  status         TEXT         NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','running','done','failed','cancelled')),
  current_stage  INTEGER      NOT NULL DEFAULT 0,     -- 0=not started, N=at stage N
  stages_done    JSONB        NOT NULL DEFAULT '[]',  -- append-only OperationStageEntry[]
  context        JSONB        NOT NULL DEFAULT '{}',  -- immutable input params for this run
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS cor_client_id_idx ON client_operation_runs (client_id);
CREATE INDEX IF NOT EXISTS cor_code_idx      ON client_operation_runs (operation_code);
CREATE INDEX IF NOT EXISTS cor_status_idx    ON client_operation_runs (status)
  WHERE status IN ('pending', 'running');

-- ── Version bump ──────────────────────────────────────────────────────────────

INSERT INTO clinic_config (key, value) VALUES ('schema_version', '"0.3.0"')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
