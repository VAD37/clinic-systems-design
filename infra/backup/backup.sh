#!/bin/sh
# Postgres backup script — runs nightly at 23:00 from crond inside the backup container.
#
# Behaviour:
#   1. pg_dump clinic + noco → /backups/postgres/daily/YYYYMMDD/
#   2. On the 1st of the month: copy today's dir → monthly/YYYYMM/ (local only)
#   3. Rotate local: delete daily dirs older than DAILY_KEEP days (default 7)
#   4. Rotate local: delete monthly dirs older than MONTHLY_KEEP days (default 90)
#   5. Upload today's dumps to R2 under daily/YYYYMMDD/
#   6. On Sunday: also upload under weekly/YYYY-Www/
#
# R2 retention is enforced by Cloudflare R2 lifecycle rules, NOT by this script:
#   - daily/   → delete after 30 days
#   - weekly/  → delete after 84 days (12 weeks)
# Configure once per bucket; see infra/backup/README on how to set them.
#
# Required env vars (set via docker-compose.prod.yml):
#   PGHOST, PGUSER, PGPASSWORD
#   BACKUP_DIR     (default /backups)
#   DAILY_KEEP     (default 7)        — local only
#   MONTHLY_KEEP   (default 90)       — local only
#   R2_BUCKET      (e.g. r2:clinic-backups/db)
#   RCLONE_CONFIG_R2_* — rclone credentials for Cloudflare R2

set -e
set -o pipefail   # so `pg_dump | gzip` fails the script if pg_dump fails

BACKUP_DIR="${BACKUP_DIR:-/backups}"
DAILY_KEEP="${DAILY_KEEP:-7}"
MONTHLY_KEEP="${MONTHLY_KEEP:-90}"
TODAY=$(date +%Y%m%d)
MONTH=$(date +%Y%m)
DAY_OF_MONTH=$(date +%d)
DAY_OF_WEEK=$(date +%u)        # 1=Mon … 7=Sun
ISO_WEEK=$(date +%G-W%V)       # e.g. 2026-W18

DAILY_DIR="$BACKUP_DIR/postgres/daily/$TODAY"
MONTHLY_DIR="$BACKUP_DIR/postgres/monthly/$MONTH"

DATABASES="clinic noco"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

# ── 1. Dump databases ────────────────────────────────────────────────────────

mkdir -p "$DAILY_DIR"
# Ensure the monthly parent exists too — step 4's `find .../monthly` runs under
# `set -e` and aborts the whole script (before the R2 upload) on a fresh host
# where no monthly snapshot has been promoted yet.
mkdir -p "$BACKUP_DIR/postgres/monthly"
log "Dumping databases to $DAILY_DIR"

for DB in $DATABASES; do
    log "  pg_dump $DB ..."
    pg_dump -h "$PGHOST" -U "$PGUSER" "$DB" | gzip > "$DAILY_DIR/$DB.sql.gz"
    SIZE=$(du -sh "$DAILY_DIR/$DB.sql.gz" | cut -f1)
    log "  ✓ $DB.sql.gz ($SIZE)"
done

# ── 2. Monthly promotion (local, 1st of month only) ──────────────────────────

if [ "$DAY_OF_MONTH" = "01" ]; then
    log "First of month — promoting daily to monthly: $MONTHLY_DIR"
    mkdir -p "$MONTHLY_DIR"
    cp "$DAILY_DIR"/*.sql.gz "$MONTHLY_DIR/"
    log "  ✓ Monthly backup saved"
fi

# ── 3. Rotate local daily backups ────────────────────────────────────────────

log "Rotating local daily backups (keep $DAILY_KEEP days)"
find "$BACKUP_DIR/postgres/daily" -maxdepth 1 -type d -name '[0-9]*' | sort | while read -r DIR; do
    DIR_DATE=$(basename "$DIR")
    DIR_TS=$(date -d "$DIR_DATE" +%s 2>/dev/null || date -j -f "%Y%m%d" "$DIR_DATE" +%s 2>/dev/null || echo 0)
    CUTOFF=$(date -d "$DAILY_KEEP days ago" +%s 2>/dev/null || date -j -v-"${DAILY_KEEP}"d +%s 2>/dev/null || echo 0)
    if [ "$DIR_TS" -lt "$CUTOFF" ] 2>/dev/null; then
        log "  Removing old daily: $DIR_DATE"
        rm -rf "$DIR"
    fi
done

# ── 4. Rotate local monthly backups ──────────────────────────────────────────

log "Rotating local monthly backups (keep $MONTHLY_KEEP days)"
find "$BACKUP_DIR/postgres/monthly" -maxdepth 1 -type d -name '[0-9]*' | sort | while read -r DIR; do
    DIR_MONTH=$(basename "$DIR")
    DIR_TS=$(date -d "${DIR_MONTH}01" +%s 2>/dev/null || date -j -f "%Y%m%d" "${DIR_MONTH}01" +%s 2>/dev/null || echo 0)
    CUTOFF=$(date -d "$MONTHLY_KEEP days ago" +%s 2>/dev/null || date -j -v-"${MONTHLY_KEEP}"d +%s 2>/dev/null || echo 0)
    if [ "$DIR_TS" -lt "$CUTOFF" ] 2>/dev/null; then
        log "  Removing old monthly: $DIR_MONTH"
        rm -rf "$DIR"
    fi
done

# ── 5. Upload to R2 (daily) ──────────────────────────────────────────────────

if [ -z "$R2_BUCKET" ]; then
    log "R2_BUCKET not set — skipping R2 upload"
    log "Backup complete."
    exit 0
fi

log "Uploading daily snapshot to R2: $R2_BUCKET/daily/$TODAY/"
for DB in $DATABASES; do
    rclone copyto "$DAILY_DIR/$DB.sql.gz" "$R2_BUCKET/daily/$TODAY/$DB.sql.gz" --log-level INFO
    log "  ✓ r2: daily/$TODAY/$DB.sql.gz"
done

# ── 6. Upload to R2 (weekly) ─────────────────────────────────────────────────
# Sunday is the canonical weekly snapshot (overwrites whatever's there).
# Other days: only upload if this ISO week has no weekly snapshot yet — this
# backfills automatically when a Sunday run was missed (RPI off / crash).

WEEKLY_PATH="$R2_BUCKET/weekly/$ISO_WEEK"

# Probe R2 for an existing weekly snapshot. `|| true` so set -e doesn't trip
# when the prefix is empty (rclone exit 0, grep exit 1).
WEEKLY_EXISTING=$(rclone lsf --max-depth 1 "$WEEKLY_PATH/" 2>/dev/null | grep -c '\.sql\.gz$' || true)

if [ "$DAY_OF_WEEK" = "7" ]; then
    log "Sunday — uploading weekly snapshot to R2: $WEEKLY_PATH/"
    UPLOAD_WEEKLY=1
elif [ "$WEEKLY_EXISTING" = "0" ]; then
    log "Weekly snapshot for $ISO_WEEK missing — backfilling from today's dump"
    UPLOAD_WEEKLY=1
else
    log "Weekly snapshot for $ISO_WEEK already exists ($WEEKLY_EXISTING file(s)) — skipping"
    UPLOAD_WEEKLY=0
fi

if [ "$UPLOAD_WEEKLY" = "1" ]; then
    for DB in $DATABASES; do
        rclone copyto "$DAILY_DIR/$DB.sql.gz" "$WEEKLY_PATH/$DB.sql.gz" --log-level INFO
        log "  ✓ r2: weekly/$ISO_WEEK/$DB.sql.gz"
    done
fi

log "Backup complete."
