-- ============================================================
-- Clinic Database Schema
-- Version: 0.23.0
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

-- Latest-prescription lookup index (one newest row per patient_code)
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

-- Sent-ledger dedup (System 4 hardening, RISK-3): outbox-driven sends stamp the
-- outbox row's stable dedup_key here. Lets the delivery worker skip-before-send on a
-- re-drive (a prior attempt that delivered + logged but crashed before marking the
-- outbox row 'sent') and lets logMessage's ON CONFLICT block a racing double-insert.
-- Existing/inbound rows keep dedup_key NULL. Added via ALTER ... IF NOT EXISTS so a
-- fresh db:init and the boot-time ensure path (ensureZaloMessagesDedupKey — make
-- prod-deploy restarts WITHOUT db:init) agree byte-for-byte. The partial unique index
-- excludes NULLs so it never collides with the legacy rows.
ALTER TABLE zalo_messages ADD COLUMN IF NOT EXISTS dedup_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS zm_dedup_key_uidx ON zalo_messages (dedup_key) WHERE dedup_key IS NOT NULL;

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

-- ── 8c. Outbox Messages (transactional outbox — System 4) ─────────────────────
-- Durable outbound-intent queue. Producers (workflow handlers, booking route) INSERT
-- a row IN THE SAME TRANSACTION as their state change; the delivery worker claims it
-- (FOR UPDATE SKIP LOCKED), sends via shared/zalo, and records the outcome. This table
-- is the ONLY retry/backoff/dead-letter machinery in the system — patient_workflow_events
-- carry none (single retry stack). dedup_key is stable (type:id:stage), never a timestamp,
-- so a re-enqueue is a no-op and can be handed to Zalo as an idempotency hint.
-- Also self-created on scheduler startup (ensureOutboxTable) — make prod-deploy restarts
-- without db:init. The DDL text here and in ensureOutboxTable() MUST stay identical.
CREATE TABLE IF NOT EXISTS outbox_messages (
  id              UUID         PRIMARY KEY,                 -- UUIDv7, generated in app code
  dedup_key       TEXT         UNIQUE NOT NULL,             -- stable idempotency key (NOT a timestamp)
  aggregate_type  TEXT         NOT NULL,                    -- 'workflow_event' | 'appointment' | 'admin_notify'
  aggregate_id    TEXT         NOT NULL,
  channel         TEXT         NOT NULL,                    -- 'zbs' | 'oa'
  template_id     TEXT,
  payload         JSONB        NOT NULL,                    -- validated OutboxPayload
  status          TEXT         NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'claimed', 'sent', 'failed', 'dead', 'skipped')),
  attempts        INT          NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
  claimed_at      TIMESTAMPTZ,                              -- set by the atomic claim; reaper resets stale ones
  last_error      JSONB,                                    -- structured ZaloApiError-derived record
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);

-- Self-migrate the status CHECK on an EXISTING table (RISK-4 drain-time gate — the
-- terminal 'skipped' status for mute-suppressed workflow_event rows). A fresh db:init
-- gets the 6-value CHECK inline above, but the boot-time ensureOutboxTable() path (make
-- prod-deploy restarts WITHOUT db:init) hits an already-created table where the inline
-- CREATE is a no-op and the OLD 5-value CHECK persists. DROP the auto-named constraint
-- then re-ADD the 6-value one; DROP IF EXISTS + ADD is idempotent across boots. MUST
-- stay identical to the ALTER pair in ensureOutboxTable() (shared/db/outbox.ts).
ALTER TABLE outbox_messages DROP CONSTRAINT IF EXISTS outbox_messages_status_check;
ALTER TABLE outbox_messages ADD CONSTRAINT outbox_messages_status_check CHECK (status IN ('pending', 'claimed', 'sent', 'failed', 'dead', 'skipped'));

-- Claim scan: cheapest lookup of the next due 'pending' batch.
CREATE INDEX IF NOT EXISTS outbox_claim_idx     ON outbox_messages (next_attempt_at)
  WHERE status = 'pending';
-- Reaper scan: stale 'claimed' rows by age.
CREATE INDEX IF NOT EXISTS outbox_reap_idx      ON outbox_messages (claimed_at)
  WHERE status = 'claimed';
-- Health/backlog scans + dead-letter counts.
CREATE INDEX IF NOT EXISTS outbox_status_idx    ON outbox_messages (status, created_at);

-- ── 8d. Workflow State (key-value singletons — System 3) ──────────────────────
-- Holds the reconcile_watermark: the reconciler (services/delivery/reconciler.ts) only
-- backfills prescription_delivery events for prescriptions created at/after this timestamp.
-- Seeded to the DEPLOY timestamp on first read (shared/db/workflow-state.ts readOrSeedWatermark)
-- so the first reconcile pass is a no-op for every historical prescription — the guard against
-- a day-one mass notification. Also self-created on scheduler startup
-- (ensureReconcileWatermarkTable) because make prod-deploy restarts WITHOUT db:init. The DDL
-- text here and in ensureReconcileWatermarkTable() MUST stay identical.
CREATE TABLE IF NOT EXISTS workflow_state (
  key        TEXT         PRIMARY KEY,   -- e.g. 'reconcile_watermark'
  value      JSONB        NOT NULL,      -- { "at": "<ISO timestamp>" }
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- ── 9. Activity cursor key ───────────────────────────────────────────────────
-- Seed data (clinic_config defaults + settings toggles) lives in backend/src/db/seed.ts.
-- Only the poll cursor is omitted from that file because its value changes at runtime.

-- ── 10. Scheduler Run Log ────────────────────────────────────────────────────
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

-- ── 10b. Health alert dedup state ────────────────────────────────────────────
-- Remembers which health checks are currently `down` and when each was last
-- emailed, so the ~15-min health job (services/healthcheck) alerts on transition
-- + at most once per HEALTHCHECK_ALERT_REPEAT_HOURS instead of every run, and can
-- send a one-shot recovery notice. Also self-created on backend-api startup
-- (ensureAlertStateTable) because `make prod-deploy` restarts without db:init.
CREATE TABLE IF NOT EXISTS alert_state (
  check_name      TEXT        PRIMARY KEY,   -- e.g. 'zalo-payment', 'service:nocodb'
  severity        TEXT        NOT NULL,      -- always 'down' while tracked
  detail          TEXT,                      -- latest detail line for the email
  since           TIMESTAMPTZ NOT NULL DEFAULT now(),  -- when this incident began
  last_alerted_at TIMESTAMPTZ,               -- last time an email went out for it
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── 10c. Structured-logger severity sink ─────────────────────────────────────
-- warn + error log lines land here (info is dropped as too noisy) so the operator
-- can FILTER BY SEVERITY in NocoDB. Written by shared/db/ops-log.ts via the
-- logger's setDbLogger seam; pruned to 30 days by cron-daily-maintenance. Also
-- self-created on startup (ensureOpsLogTable) because `make prod-deploy` restarts
-- without db:init.
CREATE TABLE IF NOT EXISTS ops_log (
  id       BIGSERIAL    PRIMARY KEY,
  ts       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  level    TEXT         NOT NULL,   -- 'warn' | 'error'
  service  TEXT         NOT NULL,   -- logger service tag, e.g. 'api', 'cron'
  msg      TEXT         NOT NULL,
  meta     JSONB                    -- structured context (may carry correlationId)
);

-- Filter/scan by recency and by severity in NocoDB.
CREATE INDEX IF NOT EXISTS ops_log_ts_idx    ON ops_log (ts);
CREATE INDEX IF NOT EXISTS ops_log_level_idx ON ops_log (level);

-- ── 10d. Monitor metric views (business + ops visibility) ────────────────────
-- Read-only SQL views aggregating tables that already exist — the "no Prometheus"
-- monitor system (Phase E). Feed the daily business digest email and the
-- /health/report `business` section. Kept idempotent with CREATE OR REPLACE and
-- ALSO self-created on backend-api startup (services/healthcheck/metrics.ts
-- ensureMetricViews) because `make prod-deploy` restarts WITHOUT running db:init —
-- same pattern as alert_state / ops_log above. The DDL text here and in
-- ensureMetricViews() MUST stay identical.

-- New patients per ISO week, last 12 weeks, zero-filled so the current + previous
-- week always have a row (positional [0]=this week, [1]=last week). Source is the
-- primary patient record `clients.created_at` — set once on first insert and never
-- touched by the vietmis upsert's ON CONFLICT (only updated_at moves), so it marks
-- when a patient first entered our system.
CREATE OR REPLACE VIEW v_weekly_new_patients AS
SELECT
  w.week_start::date                    AS week_start,
  to_char(w.week_start, 'IYYY-"W"IW')   AS iso_week,
  COUNT(c.id)::int                      AS new_patients
FROM generate_series(
       date_trunc('week', now()) - interval '11 weeks',
       date_trunc('week', now()),
       interval '1 week'
     ) AS w(week_start)
LEFT JOIN clients c
  ON date_trunc('week', c.created_at) = w.week_start
GROUP BY w.week_start
ORDER BY w.week_start DESC;

-- Outbound patient-message outcomes per VN-local day, last 30 days.
-- NOTE: sourced from patient_workflow_events, NOT zalo_messages — zalo_messages has
-- no status column (only direction/message_type/sent_at), so sent/failed/skipped
-- semantics live in patient_workflow_events.status ('done'=sent). Same source and
-- event-type set the healthcheck delivery probe uses (services/healthcheck/probes.ts).
CREATE OR REPLACE VIEW v_daily_messages AS
SELECT
  (COALESCE(executed_at, created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS day,
  COUNT(*) FILTER (WHERE status = 'done')::int    AS sent,
  COUNT(*) FILTER (WHERE status = 'failed')::int  AS failed,
  COUNT(*) FILTER (WHERE status = 'skipped')::int AS skipped
FROM patient_workflow_events
WHERE event_type IN ('prescription_delivery', 'return_reminder', 'post_checkup')
  AND COALESCE(executed_at, created_at) >= now() - interval '30 days'
GROUP BY 1
ORDER BY 1 DESC;

-- Per-job health from scheduler_run_log: newest run, last successful run, its age,
-- and 24h failure/run counts. Powers the digest's per-job table.
CREATE OR REPLACE VIEW v_job_health AS
SELECT
  job_name,
  MAX(started_at)                    FILTER (WHERE ok)  AS last_success_at,
  EXTRACT(EPOCH FROM (now() - MAX(started_at) FILTER (WHERE ok)))::bigint
                                                        AS last_success_age_seconds,
  MAX(started_at)                                       AS last_run_at,
  COUNT(*) FILTER (WHERE NOT ok AND started_at > now() - interval '24 hours')::int AS failures_24h,
  COUNT(*) FILTER (WHERE started_at > now() - interval '24 hours')::int            AS runs_24h
FROM scheduler_run_log
GROUP BY job_name
ORDER BY job_name;

-- Pending patient_workflow_events bucketed by age (of scheduled_at, else created_at).
-- Powers the digest's backlog count + breakdown.
CREATE OR REPLACE VIEW v_workflow_backlog AS
SELECT age_bucket, COUNT(*)::int AS pending_count
FROM (
  SELECT
    CASE
      WHEN now() - COALESCE(scheduled_at, created_at) < interval '1 hour' THEN '0-1h'
      WHEN now() - COALESCE(scheduled_at, created_at) < interval '1 day'  THEN '1-24h'
      WHEN now() - COALESCE(scheduled_at, created_at) < interval '7 days' THEN '1-7d'
      ELSE '7d+'
    END AS age_bucket
  FROM patient_workflow_events
  WHERE status = 'pending'
) b
GROUP BY age_bucket;

-- ── 11. Vietmis Medicines catalog ────────────────────────────────────────────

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

-- ── 11. Mini App Appointments ────────────────────────────────────────────────
-- Appointment requests submitted from the Zalo Mini App.
-- zalo_user_id is verified server-side against Zalo Open API before insert.
-- confirmation_id: daily sequential integer (1, 2, 3...) per appointment date.
-- Unique index on (zalo_user_id, appt_date_vn) turns same-day rebooking into
-- an upsert — all fields update but confirmation_id is preserved.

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
  confirmation_id  INTEGER      NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS miniapp_appt_user_idx
  ON miniapp_appointments (zalo_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS miniapp_appt_scheduled_idx
  ON miniapp_appointments (scheduled_at);

CREATE UNIQUE INDEX IF NOT EXISTS miniapp_appt_user_day_idx
  ON miniapp_appointments (zalo_user_id, ((scheduled_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date));

-- ── 12. Notifications master switch ──────────────────────────────────────────
-- Single toggle that gates every outbound Zalo send across all workflows.
-- Defaults to false on fresh install — operator must flip it on in NocoDB
-- to start sending real messages to patients.
INSERT INTO settings (key_name, enabled, description)
VALUES (
  'notifications_enabled',
  false,
  'Master switch: send Zalo notifications to patients (prescription, return reminder, post-checkup)'
)
ON CONFLICT (key_name) DO NOTHING;

INSERT INTO clinic_config (key, value) VALUES ('schema_version', '0.23.0')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();
