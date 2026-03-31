-- Production Postgres init — creates 'noco' and 'authentik' databases on first boot.
-- Runs automatically from /docker-entrypoint-initdb.d/ on a fresh volume.
-- The main 'clinic' DB is already created by POSTGRES_DB env var.
-- Uses .sql (not .sh) so Postgres runs it without needing execute permissions —
-- important when mounted from Windows where chmod +x is not preserved.
-- Note: simple CREATE DATABASE (no IF NOT EXISTS) is fine here — this script only
-- runs once on a fresh volume where these databases cannot already exist.

CREATE DATABASE "noco";
CREATE DATABASE "authentik";
