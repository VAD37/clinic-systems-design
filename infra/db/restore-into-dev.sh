#!/usr/bin/env bash
# =============================================================================
# restore-into-dev.sh  (stub S3)
#
# Restore a PRODUCTION Postgres backup dump into a LOCAL **dev** database, so the
# LAN-only debug stack (docker-compose.dev.yml) can run against realistic cloned
# data — WITHOUT any risk of overwriting production.
#
# It reuses the standing restore mechanics documented in
# docs/operations/backup-restore.md ("Full restore procedure" / "Restore
# rehearsal"): locate the newest `clinic.sql.gz` dump, `gunzip | psql` it into an
# isolated dev DB, and create the `clinic_api` reader role the dump's GRANT lines
# expect (mirroring backend/src/db/init.ts).
#
# ── WHY THIS IS SAFE ──────────────────────────────────────────────────────────
# A HARD SAFETY GUARD (see guard_db_name below) runs as the very first thing after
# argument parsing, BEFORE any database connection. It categorically refuses to
# target a production / system database:
#   • charset:   name MUST match ^[a-z0-9_]+$  → else refuse (blocks SQL injection
#                via a name that smuggles quotes/semicolons past the shape check)
#   • denylist:  clinic, noco, postgres, template0, template1  → refuse
#   • shape:     name MUST end with "_dev" OR equal "clinic_test"  → else refuse
# Any check failing exits non-zero having touched no database. There is no flag
# that disables the guard.
#
# After the dump loads, notifications are force-reset to OFF in the restored dev DB
# (a prod dump seeds notifications_enabled=true) so a dev restore can never message
# real patients.
#
# NOTE: a prod dump contains REAL patient phone numbers. Loading it into the dev
# stack is only safe because that stack runs BUILD_MODE=debug + notifications OFF
# + a full reroute to the dev phone — see docs/operations/dev-stack.md. Never load
# a prod dump into anything that can send to real patients.
#
# ── CONFIG (env vars — read here because this is a shell script, not TS) ───────
#   DB_HOST          target host          (default: localhost)
#   DB_PORT          target port          (default: 5432)
#   DB_NAME          target DEV database  (default: clinic_dev)  ← guarded
#   DB_USER          superuser to load as (default: $PGUSER or clinic_user)
#   DB_PASSWORD      superuser password   (default: $PGPASSWORD; NEVER hardcoded)
#   DB_API_PASSWORD  clinic_api reader role password
#                    (default: clinic_api_dev — a dev-only placeholder, override in env)
#   BACKUP_DIR       local dump root      (default: ./backups)
#                    dumps expected under $BACKUP_DIR/postgres/daily/<YYYYMMDD>/clinic.sql.gz
#   R2_REMOTE        rclone remote path   (default: r2:clinic-backups/db/daily)
#
# ── FLAGS ─────────────────────────────────────────────────────────────────────
#   --from-r2   pull the newest dump from Cloudflare R2 via rclone (needs rclone
#               + the `r2` remote configured) instead of the local BACKUP_DIR.
#   --fresh     DROP + CREATE the dev DB before loading (clean slate). Without it a
#               reload simply loads the dump on top of the existing dev DB.
#   -h|--help   usage.
#
# ── USAGE ─────────────────────────────────────────────────────────────────────
#   DB_NAME=clinic_dev DB_PASSWORD=... infra/db/restore-into-dev.sh
#   DB_NAME=clinic_dev DB_PASSWORD=... infra/db/restore-into-dev.sh --fresh
#   DB_NAME=clinic_dev DB_PASSWORD=... infra/db/restore-into-dev.sh --from-r2
#
# Prereqs: dev Postgres up (docker compose --env-file .env.dev -f
# docker-compose.dev.yml up -d db) and `psql` + `gunzip` on PATH (or run this
# from inside the db container). `--from-r2` additionally needs `rclone`.
# =============================================================================
set -euo pipefail

usage() {
  sed -n '2,60p' "$0" | sed 's/^# \{0,1\}//'
}

# ── defaults / env ───────────────────────────────────────────────────────────
DB_HOST="${DB_HOST:-localhost}"
DB_PORT="${DB_PORT:-5432}"
# Unset DB_NAME → safe default clinic_dev. An EXPLICITLY empty DB_NAME is kept as
# "" on purpose so the guard below refuses it (rather than silently defaulting).
if [ -z "${DB_NAME+set}" ]; then DB_NAME="clinic_dev"; fi
DB_USER="${DB_USER:-${PGUSER:-clinic_user}}"
DB_PASSWORD="${DB_PASSWORD:-${PGPASSWORD:-}}"          # superuser pw — env only, never hardcoded
DB_API_PASSWORD="${DB_API_PASSWORD:-clinic_api_dev}"   # dev-only reader placeholder
BACKUP_DIR="${BACKUP_DIR:-./backups}"
R2_REMOTE="${R2_REMOTE:-r2:clinic-backups/db/daily}"

FROM_R2=0
FRESH=0

# ── arg parse ────────────────────────────────────────────────────────────────
while [ "$#" -gt 0 ]; do
  case "$1" in
    --from-r2) FROM_R2=1 ;;
    --fresh)   FRESH=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "restore-into-dev: unknown argument '$1'" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

# =============================================================================
# HARD SAFETY GUARD — the whole point of this script.
# MUST be the first action after arg parsing and MUST run before any DB call.
# Refuses to touch a production / system database. No flag disables it.
# =============================================================================
guard_db_name() {
  local name="$1"

  if [ -z "$name" ]; then
    echo "FATAL: DB_NAME is empty — refusing. Set DB_NAME to a dev database (e.g. clinic_dev)." >&2
    exit 3
  fi

  # (0) strict charset gate — MUST run before any check that interpolates $name
  #     into SQL. A name may pass the shape check below (ends in "_dev") yet smuggle
  #     quotes/semicolons to inject SQL into the later DROP/CREATE/GRANT statements
  #     (e.g. 'x"; DROP DATABASE clinic; --_dev'). Restrict to a-z 0-9 _ so no such
  #     name ever reaches a psql call.
  [[ "$name" =~ ^[a-z0-9_]+$ ]] || { echo "FATAL: DB_NAME has illegal characters (allowed: a-z 0-9 _)" >&2; exit 3; }

  # (1) explicit denylist of prod / system database names
  case "$name" in
    clinic|noco|postgres|template0|template1)
      echo "FATAL: refusing to touch protected/production database '$name'." >&2
      echo "       This script only restores into a DEV database." >&2
      exit 3
      ;;
  esac

  # (2) belt-and-suspenders: require a dev-shaped name
  case "$name" in
    *_dev|clinic_test) : ;;  # OK — recognised dev database
    *)
      echo "FATAL: '$name' is not a recognised dev database name." >&2
      echo "       DB_NAME must end with '_dev' or equal 'clinic_test'. Refusing." >&2
      exit 3
      ;;
  esac
}
guard_db_name "$DB_NAME"
echo "Guard OK: target DB '$DB_NAME' is a dev database."

# Test hook: GUARD_ONLY=1 exits here — right after the guard passes and BEFORE any
# database connection — so the guard can be exercised in isolation (see
# restore-into-dev.guard.test.sh). Never set in normal operation.
if [ -n "${GUARD_ONLY:-}" ]; then
  echo "GUARD_ONLY set — guard passed for '$DB_NAME', exiting before any DB action."
  exit 0
fi

# ── temp download cleanup ────────────────────────────────────────────────────
TMP_DL=""
cleanup() { [ -n "$TMP_DL" ] && rm -rf "$TMP_DL"; }
trap cleanup EXIT

# ── locate the newest dump (NO database action here) ─────────────────────────
# Dump filenames are the fixed `clinic.sql.gz`; the DATE lives in the parent
# directory (YYYYMMDD), which sorts chronologically — so newest = last after a
# lexical sort. Deterministic.
DUMP=""
if [ "$FROM_R2" = "1" ]; then
  command -v rclone >/dev/null 2>&1 || {
    echo "FATAL: --from-r2 was given but 'rclone' is not installed / on PATH." >&2
    exit 4
  }
  latest_date="$(rclone lsf --dirs-only "$R2_REMOTE/" 2>/dev/null | sed 's#/$##' | sort | tail -1)"
  [ -n "$latest_date" ] || {
    echo "FATAL: no dated dump directories found under '$R2_REMOTE/'." >&2
    exit 4
  }
  TMP_DL="$(mktemp -d)"
  echo "Fetching newest dump from R2: $R2_REMOTE/$latest_date/clinic.sql.gz"
  rclone copyto "$R2_REMOTE/$latest_date/clinic.sql.gz" "$TMP_DL/clinic.sql.gz"
  DUMP="$TMP_DL/clinic.sql.gz"
else
  search_root="$BACKUP_DIR/postgres/daily"
  [ -d "$search_root" ] || search_root="$BACKUP_DIR"
  DUMP="$(find "$search_root" -type f -name 'clinic*.sql.gz' 2>/dev/null | sort | tail -1 || true)"
  [ -n "$DUMP" ] || {
    echo "FATAL: no clinic*.sql.gz dump found under '$search_root'." >&2
    echo "       Put one under \$BACKUP_DIR/postgres/daily/<YYYYMMDD>/clinic.sql.gz," >&2
    echo "       point BACKUP_DIR at your dump directory, or pass --from-r2." >&2
    exit 4
  }
fi
echo "Using dump: $DUMP"

# ── tooling checks (only now that we have a dump to load) ─────────────────────
command -v psql   >/dev/null 2>&1 || { echo "FATAL: 'psql' not found (install postgresql-client, or run inside the db container)." >&2; exit 5; }
command -v gunzip >/dev/null 2>&1 || { echo "FATAL: 'gunzip' not found." >&2; exit 5; }

export PGPASSWORD="$DB_PASSWORD"
PSQL_ADMIN=(psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d postgres -v ON_ERROR_STOP=1 --no-psqlrc -q)

# ── create / recreate the target dev DB ──────────────────────────────────────
db_exists="$("${PSQL_ADMIN[@]}" -tAc "SELECT 1 FROM pg_database WHERE datname='$DB_NAME'" || true)"

if [ "$FRESH" = "1" ] && [ "$db_exists" = "1" ]; then
  echo "--fresh: dropping and recreating dev database '$DB_NAME' ..."
  "${PSQL_ADMIN[@]}" -c \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='$DB_NAME' AND pid <> pg_backend_pid();" >/dev/null
  "${PSQL_ADMIN[@]}" -c "DROP DATABASE IF EXISTS \"$DB_NAME\";"
  db_exists=""
fi

if [ "$db_exists" != "1" ]; then
  echo "Creating dev database '$DB_NAME' ..."
  "${PSQL_ADMIN[@]}" -c "CREATE DATABASE \"$DB_NAME\";"
else
  echo "Dev database '$DB_NAME' already exists — the dump load will replace its data."
fi

# ── ensure the clinic_api reader role exists (roles are cluster-global) ───────
# The clinic dump carries `GRANT ... TO clinic_api` lines that error if the role
# is missing, so create it BEFORE loading (mirrors backup-restore.md step 2 and
# backend/src/db/init.ts ensureReaderUser).
role_exists="$("${PSQL_ADMIN[@]}" -tAc "SELECT 1 FROM pg_roles WHERE rolname='clinic_api'" || true)"
if [ "$role_exists" != "1" ]; then
  echo "Creating reader role 'clinic_api' ..."
  safe_pw="${DB_API_PASSWORD//\'/\'\'}"   # escape single quotes for the SQL literal
  "${PSQL_ADMIN[@]}" -c "CREATE ROLE clinic_api LOGIN PASSWORD '$safe_pw';"
else
  echo "Reader role 'clinic_api' already exists."
fi

# ── load the dump ─────────────────────────────────────────────────────────────
echo "Loading dump into '$DB_NAME' (this replaces existing data) ..."
gunzip -c "$DUMP" | psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" --no-psqlrc

# ── force notifications OFF in the restored dev DB (A3 safety) ─────────────────
# A prod dump's `settings` row carries notifications_enabled=true (the live prod
# value), which overwrites schema.sql's enabled=false seed. Re-assert OFF so a dev
# restore can never send real Zalo messages to patients. Idempotent. ON_ERROR_STOP=1
# so this fails LOUDLY rather than silently leaving notifications enabled.
echo "Forcing notifications OFF in restored dev DB ..."
psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" --no-psqlrc -q -v ON_ERROR_STOP=1 \
  -c "UPDATE settings SET enabled = false WHERE key_name = 'notifications_enabled';"
echo "reset notifications_enabled=false in restored dev DB"

# ── (re)apply clinic_api grants, mirroring backend/src/db/init.ts ─────────────
# Idempotent. Runs AFTER the load so table-level grants land on restored tables.
# No ON_ERROR_STOP: if a table is absent in this dump the grant just warns.
echo "Applying clinic_api grants (mirror db/init.ts) ..."
psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" --no-psqlrc -q <<SQL
GRANT CONNECT ON DATABASE "$DB_NAME" TO clinic_api;
GRANT USAGE ON SCHEMA public TO clinic_api;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO clinic_api;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO clinic_api;
GRANT INSERT, UPDATE ON miniapp_appointments TO clinic_api;
GRANT INSERT, UPDATE ON zalo_contacts TO clinic_api;
GRANT INSERT ON zalo_messages TO clinic_api;
GRANT INSERT ON ops_log TO clinic_api;
GRANT INSERT ON outbox_messages TO clinic_api;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO clinic_api;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO clinic_api;
SQL

# ── summary ───────────────────────────────────────────────────────────────────
echo ""
echo "──────────────── restore-into-dev summary ────────────────"
echo "  target DB : $DB_NAME @ $DB_HOST:$DB_PORT"
echo "  dump used : $DUMP"
rows="$(psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" --no-psqlrc -tAc -v ON_ERROR_STOP=1 "
  SELECT 'vietmis_patients='       || count(*) FROM vietmis_patients
  UNION ALL SELECT 'vietmis_prescriptions=' || count(*) FROM vietmis_prescriptions
  UNION ALL SELECT 'miniapp_appointments='  || count(*) FROM miniapp_appointments;" 2>/dev/null || true)"
if [ -n "$rows" ]; then
  echo "$rows" | sed 's/^/  rows: /'
else
  echo "  rows: (summary skipped — expected tables not found in this dump)"
fi
echo "───────────────────────────────────────────────────────────"
echo "Done. Re-running reloads the dump; pass --fresh to DROP+CREATE the DB first."
