-- ============================================================
-- Clinic Database — Minimal Bootstrap Schema
-- Version: 0.1.0
--
-- SCOPE: Only tables confirmed needed before crawler runs.
-- Vietmis patient/activity tables will be added in a future
-- migration AFTER the Playwright scout defines the data structure.
--
-- All statements use IF NOT EXISTS — safe to run multiple times.
-- ============================================================

-- ── 1. Clinic Config (key-value) ──────────────────────────────────────────────
-- Flexible store for clinic settings, feature flags, operational state.
-- Value is JSONB so any shape can be stored without schema changes.
--
-- Known keys:
--   clinic_name     "Phòng Khám Cơ Xương Khớp"
--   clinic_phone    "0968945045"
--   db_status       "ok" | "error"
--   schema_version  "0.1.0"
--
CREATE TABLE IF NOT EXISTS clinic_config (
  key        VARCHAR(100) PRIMARY KEY,
  value      JSONB        NOT NULL,
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Seed initial clinic data — safe to re-run (ON CONFLICT DO NOTHING)
INSERT INTO clinic_config (key, value) VALUES
  ('clinic_name',    '"Phòng Khám Cơ Xương Khớp"'),
  ('clinic_phone',   '"0968945045"'),
  ('db_status',      '"ok"'),
  ('schema_version', '"0.1.0"')
ON CONFLICT (key) DO NOTHING;
