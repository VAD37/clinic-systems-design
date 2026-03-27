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
