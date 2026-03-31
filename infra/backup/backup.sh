#!/bin/sh
# Postgres backup script — runs nightly at 23:00 from crond inside the backup container.
#
# Behaviour:
#   1. pg_dump all 3 databases → /backups/postgres/daily/YYYYMMDD/
#   2. On the 1st of the month: copy today's dir → monthly/YYYYMM/
#   3. Rotate: delete daily dirs older than DAILY_KEEP days (default 7)
#   4. Rotate: delete monthly dirs older than MONTHLY_KEEP days (default 90)
#   5. Upload today's 3 dumps to Cloudflare R2 (single latest — overwrites)
#
# Required env vars (set via docker-compose.prod.yml):
#   PGHOST, PGUSER, PGPASSWORD
#   BACKUP_DIR     (default /backups)
#   DAILY_KEEP     (default 7)
#   MONTHLY_KEEP   (default 90)
#   R2_BUCKET      (e.g. r2:clinic-backups/db)
#   RCLONE_CONFIG_R2_* — rclone credentials for Cloudflare R2

set -e

BACKUP_DIR="${BACKUP_DIR:-/backups}"
DAILY_KEEP="${DAILY_KEEP:-7}"
MONTHLY_KEEP="${MONTHLY_KEEP:-90}"
TODAY=$(date +%Y%m%d)
MONTH=$(date +%Y%m)
DAY_OF_MONTH=$(date +%d)

DAILY_DIR="$BACKUP_DIR/postgres/daily/$TODAY"
MONTHLY_DIR="$BACKUP_DIR/postgres/monthly/$MONTH"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

# ── 1. Dump all 3 databases ──────────────────────────────────────────────────

mkdir -p "$DAILY_DIR"
log "Dumping databases to $DAILY_DIR"

for DB in clinic noco authentik; do
    log "  pg_dump $DB ..."
    pg_dump -h "$PGHOST" -U "$PGUSER" "$DB" | gzip > "$DAILY_DIR/$DB.sql.gz"
    SIZE=$(du -sh "$DAILY_DIR/$DB.sql.gz" | cut -f1)
    log "  ✓ $DB.sql.gz ($SIZE)"
done

# ── 2. Monthly promotion (1st of month only) ─────────────────────────────────

if [ "$DAY_OF_MONTH" = "01" ]; then
    log "First of month — promoting daily to monthly: $MONTHLY_DIR"
    mkdir -p "$MONTHLY_DIR"
    cp "$DAILY_DIR"/*.sql.gz "$MONTHLY_DIR/"
    log "  ✓ Monthly backup saved"
fi

# ── 3. Rotate daily backups ───────────────────────────────────────────────────

log "Rotating daily backups (keep $DAILY_KEEP days)"
find "$BACKUP_DIR/postgres/daily" -maxdepth 1 -type d -name '[0-9]*' | sort | while read -r DIR; do
    DIR_DATE=$(basename "$DIR")
    # Convert YYYYMMDD to a comparable format
    DIR_TS=$(date -d "$DIR_DATE" +%s 2>/dev/null || date -j -f "%Y%m%d" "$DIR_DATE" +%s 2>/dev/null || echo 0)
    CUTOFF=$(date -d "$DAILY_KEEP days ago" +%s 2>/dev/null || date -j -v-"${DAILY_KEEP}"d +%s 2>/dev/null || echo 0)
    if [ "$DIR_TS" -lt "$CUTOFF" ] 2>/dev/null; then
        log "  Removing old daily: $DIR_DATE"
        rm -rf "$DIR"
    fi
done

# ── 4. Rotate monthly backups ─────────────────────────────────────────────────

log "Rotating monthly backups (keep $MONTHLY_KEEP days)"
find "$BACKUP_DIR/postgres/monthly" -maxdepth 1 -type d -name '[0-9]*' | sort | while read -r DIR; do
    DIR_MONTH=$(basename "$DIR")
    # Treat YYYYMM as the 1st of that month for age calculation
    DIR_TS=$(date -d "${DIR_MONTH}01" +%s 2>/dev/null || date -j -f "%Y%m%d" "${DIR_MONTH}01" +%s 2>/dev/null || echo 0)
    CUTOFF=$(date -d "$MONTHLY_KEEP days ago" +%s 2>/dev/null || date -j -v-"${MONTHLY_KEEP}"d +%s 2>/dev/null || echo 0)
    if [ "$DIR_TS" -lt "$CUTOFF" ] 2>/dev/null; then
        log "  Removing old monthly: $DIR_MONTH"
        rm -rf "$DIR"
    fi
done

# ── 5. Upload to Cloudflare R2 ────────────────────────────────────────────────

if [ -n "$R2_BUCKET" ]; then
    log "Uploading to R2: $R2_BUCKET"
    for DB in clinic noco authentik; do
        rclone copyto "$DAILY_DIR/$DB.sql.gz" "$R2_BUCKET/$DB.sql.gz" --log-level INFO
        log "  ✓ r2: $DB.sql.gz"
    done
else
    log "R2_BUCKET not set — skipping R2 upload"
fi

log "Backup complete."
