-- ============================================================
-- Clinic Database Schema
-- Version: 0.9.2
--
-- All statements use IF NOT EXISTS / ON CONFLICT — safe to run multiple times.
-- Run via: npm run db:init (from backend/) or make db-init (from root)
-- ============================================================

-- ── 1. Clinic Config (key-value) ──────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS clinic_config (
  key        VARCHAR(100) PRIMARY KEY,
  value      TEXT         NOT NULL,
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);

INSERT INTO clinic_config (key, value) VALUES
  ('clinic_name',    'Phòng Khám Cơ Xương Khớp'),
  ('clinic_phone',   '0968945045'),
  ('db_status',      'ok'),
  ('schema_version', '0.9.2')
ON CONFLICT (key) DO NOTHING;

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
  last_examination_date TEXT,                          -- sortable ISO date "YYYY-MM-DD"
  next_examination_date TEXT,                          -- sortable ISO date "YYYY-MM-DD"
  last_diagnosis   TEXT,                               -- latest diagnosis for quick triage
  profile_photo    TEXT,                               -- NocoDB attachment JSON for patient profile image
  -- Operational state — managed by cron/zalo, NOT touched by vietmis sync
  tags             TEXT[]       NOT NULL DEFAULT '{}', -- derived cache of patient_workflows status
  agent_notes      TEXT,                               -- AI agent memo memory for this patient
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Existing deployments: add new exam timestamp columns without dropping data.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS last_examination_date TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS next_examination_date TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS last_diagnosis TEXT;
ALTER TABLE clients DROP COLUMN IF EXISTS last_examination_unix;
ALTER TABLE clients DROP COLUMN IF EXISTS next_examination_unix;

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
  next_exam_date       BIGINT,                                 -- unix_timestamp (seconds) //@TODO should have use _unix so it easier to remember this is unix timestamp and not ISO date
  doctor_name          TEXT,                                   -- Người lập
  created_date_raw     TEXT,                                   -- "25/02/2026 12:52"
  created_at_unix      BIGINT,                                 -- unix_timestamp (seconds)
  first_synced_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_synced_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_data             JSONB                                   -- merged list + detail JSON
);

CREATE INDEX IF NOT EXISTS vpresc_patient_id_idx ON vietmis_prescriptions (vietmis_patient_id)
  WHERE vietmis_patient_id IS NOT NULL;

-- Latest-prescription lookup index for v_clients_clinical (one newest row per patient_code)
CREATE INDEX IF NOT EXISTS vpresc_patient_latest_idx
  ON vietmis_prescriptions (patient_code, created_at_unix DESC, id DESC);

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

-- ── 9. Cron toggle + activity cursor keys ─────────────────────────────────────
-- Per-job enabled flags (toggle without restart) + refresh cursor.

INSERT INTO clinic_config (key, value) VALUES
  ('cron_sync_patients',                    '{"enabled":true,"cron":"0 19 * * *","note":"02:00 VN (UTC+7)"}'),
  ('cron_incremental_prescription_refresh', '{"enabled":true,"minutes":5}'),
  ('cron_poll_new_patients',                '{"enabled":false,"note":"legacy alias — unused"}'),
  ('cron_reminder_check',                   '{"enabled":false,"cron":"0 23 * * *","note":"06:00 VN (UTC+7) — appointment reminders, disabled until Zalo integration complete"}'),
  ('cron_post_exam_check',                  '{"enabled":false,"cron":"0 12 * * *","note":"19:00 VN (UTC+7) — post-checkup messages, disabled until Zalo integration complete"}'),
  ('workflow_post_exam_enabled',             '"true"'),
  ('cron_admin_digest',                     '{"enabled":false,"cron":"0 7 * * *","note":"14:00 VN (UTC+7) — Zalo, disabled until integration complete"}'),
  ('cron_last_seen_activity_code',          '{"code":null}')
ON CONFLICT (key) DO NOTHING;

-- ── 10. Clients clinical view (v0.9.2) ──────────────────────────────────────
-- Read-only projection for NocoDB: profile + latest exam + latest medicines.
-- Latest exam rule: created_at_unix DESC NULLS LAST, tie-breaker id DESC.
-- All exported date fields are ISO 8601 UTC text.

DROP VIEW IF EXISTS v_clients_clinical;

CREATE VIEW v_clients_clinical AS
SELECT
  c.id AS uuid,
  c.patient_code AS vietmis_patient_code,
  CASE
    WHEN c.patient_code IS NULL OR c.patient_code = '' THEN NULL
    ELSE '/patient/' || c.patient_code
  END AS vietmis_patient_ref,
  c.phone_normalized,
  CASE
    WHEN vp_age.age_years IS NOT NULL AND vp_gender.gender_label IS NOT NULL THEN
      COALESCE(c.full_name, vp.full_name, '') || ' (' || vp_age.age_years || ', ' || vp_gender.gender_label || ')'
    WHEN vp_age.age_years IS NOT NULL THEN
      COALESCE(c.full_name, vp.full_name, '') || ' (' || vp_age.age_years || ')'
    WHEN vp_gender.gender_label IS NOT NULL THEN
      COALESCE(c.full_name, vp.full_name, '') || ' (' || vp_gender.gender_label || ')'
    ELSE
      COALESCE(c.full_name, vp.full_name, '')
  END AS patient_display,
  c.tags,
  c.agent_notes,
  c.profile_photo,
  COALESCE(lp.prescription_code, exam_fb.prescription_id) AS latest_prescription_code,
  COALESCE(lp.diagnosis, exam_fb.diagnosis) AS last_examination_result,
  exam_fb.note AS last_examination_note,
  meds.latest_medicines_text,
  COALESCE(lp.created_at_unix, exam_fb.exam_unix) AS last_examination_unix,
  CASE
    WHEN COALESCE(lp.created_at_unix, exam_fb.exam_unix) IS NULL THEN NULL
    ELSE to_timestamp(COALESCE(lp.created_at_unix, exam_fb.exam_unix))
  END AS last_examination_at,
  CASE
    WHEN COALESCE(lp.created_at_unix, exam_fb.exam_unix) IS NULL THEN NULL
    ELSE to_char(to_timestamp(COALESCE(lp.created_at_unix, exam_fb.exam_unix)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  END AS last_examination_at_iso,
  lp.next_exam_date AS proposed_re_examination_unix,
  CASE
    WHEN lp.next_exam_date IS NULL THEN NULL
    ELSE to_timestamp(lp.next_exam_date)
  END AS proposed_re_examination_at,
  CASE
    WHEN lp.next_exam_date IS NULL THEN NULL
    ELSE to_char(to_timestamp(lp.next_exam_date) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
  END AS proposed_re_examination_at_iso,
  CASE
    WHEN COALESCE(lp.created_at_unix, exam_fb.exam_unix) IS NULL THEN NULL
    ELSE FLOOR(EXTRACT(EPOCH FROM (timezone('UTC', now()) - to_timestamp(COALESCE(lp.created_at_unix, exam_fb.exam_unix)))) / 86400)::INT
  END AS days_since_last_examination,
  CASE
    WHEN COALESCE(lp.created_at_unix, exam_fb.exam_unix) IS NULL THEN FALSE
    ELSE to_timestamp(COALESCE(lp.created_at_unix, exam_fb.exam_unix)) >= timezone('UTC', now()) - INTERVAL '7 days'
  END AS visited_last_7_days,
  CASE
    WHEN COALESCE(lp.created_at_unix, exam_fb.exam_unix) IS NULL THEN FALSE
    ELSE to_timestamp(COALESCE(lp.created_at_unix, exam_fb.exam_unix)) >= timezone('UTC', now()) - INTERVAL '30 days'
  END AS visited_last_30_days,
  CASE
    WHEN COALESCE(lp.created_at_unix, exam_fb.exam_unix) IS NULL THEN FALSE
    ELSE to_timestamp(COALESCE(lp.created_at_unix, exam_fb.exam_unix)) >= timezone('UTC', now()) - INTERVAL '90 days'
  END AS visited_last_90_days,
  CASE
    WHEN COALESCE(lp.created_at_unix, exam_fb.exam_unix) IS NULL THEN FALSE
    ELSE to_timestamp(COALESCE(lp.created_at_unix, exam_fb.exam_unix)) >= timezone('UTC', now()) - INTERVAL '365 days'
  END AS visited_last_year,
  to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS client_created_at_iso,
  to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS client_updated_at_iso
FROM clients c
LEFT JOIN vietmis_patients vp ON vp.client_id = c.id
LEFT JOIN LATERAL (
  SELECT
    p.id,
    p.prescription_code,
    p.diagnosis,
    p.created_at_unix,
    p.next_exam_date
  FROM vietmis_prescriptions p
  WHERE p.patient_code = c.patient_code
  ORDER BY p.created_at_unix DESC NULLS LAST, p.id DESC
  LIMIT 1
) lp ON TRUE
LEFT JOIN LATERAL (
  SELECT
    NULLIF(e->>'prescriptionId', '') AS prescription_id,
    NULLIF(e->>'diagnosis', '')      AS diagnosis,
    NULLIF(e->>'note', '')           AS note,
    CASE
      WHEN NULLIF(e->>'date', '') ~ '^\d{2}/\d{2}/\d{4}$'
      THEN EXTRACT(EPOCH FROM to_timestamp(NULLIF(e->>'date', ''), 'DD/MM/YYYY'))::BIGINT
      ELSE NULL
    END AS exam_unix
  FROM jsonb_array_elements(COALESCE(vp.raw_data->'exams', '[]'::jsonb)) AS e
  ORDER BY
    CASE
      WHEN NULLIF(e->>'date', '') ~ '^\d{2}/\d{2}/\d{4}$'
      THEN EXTRACT(EPOCH FROM to_timestamp(NULLIF(e->>'date', ''), 'DD/MM/YYYY'))::BIGINT
      ELSE NULL
    END DESC NULLS LAST
  LIMIT 1
) exam_fb ON TRUE
LEFT JOIN LATERAL (
  SELECT
    string_agg(
      trim(
        COALESCE(m.name, '') ||
        CASE
          WHEN m.quantity IS NOT NULL OR m.unit IS NOT NULL
            THEN ' | ' || COALESCE(m.quantity::TEXT, '?') || COALESCE(' ' || m.unit, '')
          ELSE ''
        END ||
        CASE
          WHEN m.usage IS NOT NULL AND m.usage <> ''
            THEN ' | ' || m.usage
          ELSE ''
        END
      ),
      E'\n'
      ORDER BY m.sort_order
    ) AS latest_medicines_text
  FROM vietmis_prescription_medicines m
  WHERE m.prescription_code = lp.prescription_code
) meds ON TRUE
LEFT JOIN LATERAL (
  SELECT
    CASE
      WHEN vp.age_birth_raw IS NULL THEN NULL
      WHEN vp.age_birth_raw ~ '([12][0-9]{3})' THEN
        GREATEST(
          0,
          EXTRACT(YEAR FROM timezone('UTC', now()))::INT -
          substring(vp.age_birth_raw FROM '([12][0-9]{3})')::INT
        )
      ELSE NULL
    END AS age_years
) vp_age ON TRUE
LEFT JOIN LATERAL (
  SELECT
    CASE vp.gender
      WHEN 'male'   THEN 'male'
      WHEN 'female' THEN 'female'
      WHEN 'other'  THEN 'other'
      ELSE NULL
    END AS gender_label
) vp_gender ON TRUE;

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

-- ── Version bump ──────────────────────────────────────────────────────────────

INSERT INTO clinic_config (key, value) VALUES ('schema_version', '0.9.3')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
