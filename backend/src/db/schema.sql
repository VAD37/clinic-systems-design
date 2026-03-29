-- ============================================================
-- Clinic Database Schema
-- Version: 0.7.0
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
  ('schema_version', '"0.7.0"')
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
  gender             TEXT         CHECK (gender IN ('male', 'female', 'unknown')),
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

-- ── 6. Clients ────────────────────────────────────────────────────────────────
-- PRIMARY patient record. Created first; vietmis_patients FKs back to this table.
-- Operational state (tags, agent_notes) managed by cron/zalo — never overwritten by vietmis sync.
-- Tags are a DERIVED CACHE from patient_workflows. Source of truth is patient_workflows.

CREATE TABLE IF NOT EXISTS clients (
  id                       UUID         PRIMARY KEY,           -- UUIDv7, generated in app code
  patient_code             TEXT         UNIQUE,                    -- "BN260225002" — links to vietmis world
  zalo_contact_id          BIGINT,                             -- FK to zalo_contacts.id (added below)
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
  tags                     TEXT[]       NOT NULL DEFAULT '{}', -- derived cache of patient_workflows status
  agent_notes              TEXT,                               -- AI agent memory for this patient
  created_at               TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Drop old FK column from clients (vietmis_patients now FKs to clients, not the reverse)
ALTER TABLE clients DROP COLUMN IF EXISTS vietmis_patient_id;

-- Add patient_code to clients (links to vietmis_patients.patient_code for direct queries)
ALTER TABLE clients ADD COLUMN IF NOT EXISTS patient_code TEXT UNIQUE;

-- ── 6b. Add client_id FK to vietmis_patients ─────────────────────────────────
-- Reverse the relationship: vietmis_patients.client_id → clients.id

ALTER TABLE vietmis_patients
  ADD COLUMN IF NOT EXISTS client_id UUID REFERENCES clients(id) ON DELETE SET NULL;

-- UNIQUE: one vietmis_patient ↔ one client (NULL = not yet linked, allowed multiple times)
CREATE UNIQUE INDEX IF NOT EXISTS vp_client_id_unique_idx ON vietmis_patients (client_id)
  WHERE client_id IS NOT NULL;

-- ── 6c. Add FK columns to vietmis_prescriptions ───────────────────────────────
-- Keep patient_code (TEXT) as readable business key; add BIGINT FK for relational integrity.

ALTER TABLE vietmis_prescriptions
  ADD COLUMN IF NOT EXISTS vietmis_patient_id BIGINT REFERENCES vietmis_patients(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS vpresc_patient_id_idx ON vietmis_prescriptions (vietmis_patient_id)
  WHERE vietmis_patient_id IS NOT NULL;

-- Backfill from existing data (idempotent: only fills NULL rows)
UPDATE vietmis_prescriptions pr
   SET vietmis_patient_id = vp.id
  FROM vietmis_patients vp
 WHERE pr.patient_code = vp.patient_code
   AND pr.vietmis_patient_id IS NULL;

-- ── 6d. Add FK columns to vietmis_prescription_medicines ──────────────────────
-- Replace soft prescription_code link with hard BIGINT FK.

ALTER TABLE vietmis_prescription_medicines
  ADD COLUMN IF NOT EXISTS vietmis_prescription_id BIGINT REFERENCES vietmis_prescriptions(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS vpm_prescription_id_idx ON vietmis_prescription_medicines (vietmis_prescription_id)
  WHERE vietmis_prescription_id IS NOT NULL;

-- Backfill from existing data (idempotent)
UPDATE vietmis_prescription_medicines pm
   SET vietmis_prescription_id = pr.id
  FROM vietmis_prescriptions pr
 WHERE pm.prescription_code = pr.prescription_code
   AND pm.vietmis_prescription_id IS NULL;

-- ── 6e. Add FK columns to vietmis_patient_files ───────────────────────────────
-- Keep patient_code (TEXT) as readable key; add BIGINT FK for joins.

ALTER TABLE vietmis_patient_files
  ADD COLUMN IF NOT EXISTS vietmis_patient_id BIGINT REFERENCES vietmis_patients(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS vpf_patient_id_idx ON vietmis_patient_files (vietmis_patient_id)
  WHERE vietmis_patient_id IS NOT NULL;

-- Backfill from existing data (idempotent)
UPDATE vietmis_patient_files pf
   SET vietmis_patient_id = vp.id
  FROM vietmis_patients vp
 WHERE pf.patient_code = vp.patient_code
   AND pf.vietmis_patient_id IS NULL;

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

-- ── 7c. Wire clients.zalo_contact_id FK ──────────────────────────────────────
-- zalo_contacts must exist before this constraint can be added.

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

-- ── 8. Patient Workflows ───────────────────────────────────────────────────────
-- Source of truth for all workflow state. One row per active operation.
-- Multiple rows per patient are valid (e.g. medicine_delivery + return_reminder coexist).
-- NocoDB: link patient_id → clients for inline display of patient name, phone, etc.

DROP TABLE IF EXISTS client_operation_runs;  -- replaced by patient_workflows

CREATE TABLE IF NOT EXISTS patient_workflows (
  id           UUID         PRIMARY KEY,           -- UUIDv7, generated in app code
  patient_id   UUID         NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  workflow     TEXT         NOT NULL,              -- 'post_exam'
  stage        TEXT         NOT NULL,              -- 'medicine_delivery' | 'return_reminder' | 'post_checkup'
  status       TEXT         NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'running', 'paused', 'done', 'failed')),
  scheduled_at TIMESTAMPTZ,                        -- when to act (null = immediately)
  metadata     JSONB        NOT NULL DEFAULT '{}', -- prescription_code, retry_count, zalo_msg_id, etc.
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS pw_patient_id_idx     ON patient_workflows (patient_id);
CREATE INDEX IF NOT EXISTS pw_status_sched_idx   ON patient_workflows (scheduled_at)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS pw_workflow_stage_idx ON patient_workflows (workflow, stage);
CREATE INDEX IF NOT EXISTS pw_status_active_idx  ON patient_workflows (status)
  WHERE status IN ('pending', 'running');

-- ── 9. Cron toggle + activity cursor keys ─────────────────────────────────────
-- Per-job enabled flags (toggle without restart) + poll cursor.

INSERT INTO clinic_config (key, value) VALUES
  ('cron_sync_patients_enabled',     'false'),
  ('cron_poll_new_patients_enabled', 'false'),
  ('cron_reminder_check_enabled',    'false'),
  ('cron_post_exam_check_enabled',   'false'),
  ('cron_admin_digest_enabled',      'false'),
  ('cron_last_seen_activity_code',   'null')
ON CONFLICT (key) DO NOTHING;

-- ── Version bump ──────────────────────────────────────────────────────────────

INSERT INTO clinic_config (key, value) VALUES ('schema_version', '"0.7.0"')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
