---
name: backup-restore
description: Standing backup + restore reference — what is backed up where, R2 off-site status, full restore procedure, RPO/RTO, and the (not yet executed) restore-rehearsal procedure.
---

# Backup & Restore

> Status: CURRENT — verified 2026-07-21 against `infra/backup/backup.sh`,
> `infra/backup/Dockerfile`, `docker-compose.prod.yml`, and this branch's R2-fix commits.
> Extracted from the one-time migration runbook (`docs/dev/migration-do.md`) so restore
> knowledge no longer lives only inside a HISTORICAL doc.

---

## What is backed up — and what is NOT

| Data | Backed up? | Where | Notes |
|---|---|---|---|
| Postgres `clinic` + `noco` | **Yes** — nightly | local + R2 (below) | The only actively backed-up state |
| MinIO patient images/files (`./minio-data/`) | **No** | — | Re-scrapable from vietmis (slow; URLs 404 until re-scraped). Copy `minio-data/` manually before risky host work |
| Zalo tokens (`./.secrets/`) | **No** | — | Loss = manual OA re-auth (`npm run zalo:auth`, Zalo API Explorer) — single-person SPOF, must-fix M8/M10 |
| vietmis session cache (`cache_data` volume) | No | — | Regenerates on next login |
| NocoDB metadata | Yes (inside the `noco` dump) | with Postgres | The `nocodb_data` volume is not needed for restore |
| `.env.production` | Yes (as SOPS `secrets.production.env` in git) | GitHub | Never written to disk — injected in-memory via `sops exec-env` at deploy; needs an age key registered in `.sops.yaml` |
| `logs/app.log` | No | — | Ephemeral inside containers; gone on rebuild (see [data-retention.md](data-retention.md)) |

## Mechanism

The `clinic_backup` container (Alpine + `postgresql16-client` + `rclone`, `TZ=Asia/Ho_Chi_Minh`)
runs crond; `/backup.sh` fires **nightly at 23:00 VN**:

1. `pg_dump clinic` + `pg_dump noco` → gzip → `/backups/postgres/daily/YYYYMMDD/` — a
   host **bind-mount** at `<repo>/backups/` (ignore the misleading legacy
   `clinic-backend_backup_data` Docker volume — see [troubleshooting.md](troubleshooting.md)).
2. 1st of month: copy the daily set → `monthly/YYYYMM/` (local only).
3. Local rotation: **7 daily** dirs kept (`DAILY_KEEP`), **monthly kept 90 days**
   (`MONTHLY_KEEP`).
4. rclone upload → R2 `r2:clinic-backups/db/daily/YYYYMMDD/`; Sundays additionally
   `weekly/YYYY-Www/`.
5. R2 retention is enforced by **bucket lifecycle rules** (daily 30 d, weekly 84 d) —
   the script never deletes from R2.

Typical sizes: `clinic.sql.gz` ~2.5 MB, `noco.sql.gz` ~80 KB.
Manual trigger: `make prod-backup-now`. Inspect R2:

```bash
docker exec clinic_backup rclone lsl r2:clinic-backups/db/daily/ | tail
```

> `make prod-deploy` does **not** rebuild the backup container — changes to
> `infra/backup/` need a manual `make prod-run CMD='docker compose -f docker-compose.prod.yml build backup && docker compose -f docker-compose.prod.yml up -d --force-recreate backup'`.

## R2 off-site status (honest accounting)

- The R2 leg failed `AccessDenied 403` on **every run** from first deploy until
  **2026-07-21** — for that whole period the only real copies were local disk on the
  same host (i.e., no true DR).
- Fixed 2026-07-21 by three commits that rode along on this docs branch:
  `354e0e6` (new object-scoped R&W token + `RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true` —
  object-scoped tokens can't do rclone's bucket pre-check), `f8bb66b` (correct token
  value in secrets), `76666af` (create `monthly/` up front so `set -e` didn't abort the
  script before the upload on a fresh host).
- **Verified working** on 2026-07-21: daily + weekly objects observed landing in
  `r2:clinic-backups/db/` (recorded in `docs/dev/migration-do.md` cutover item 3).
- **Not verified:** any restore from R2. No restore rehearsal has ever been executed
  (must-fix R10 residual). There are **no R2 objects from before 2026-07-21** — do not
  expect historical off-site dumps.

## RPO / RTO

- **RPO: 24 hours.** One dump per night at 23:00 VN. Worst case loses a full day of
  writes. In practice the *unrecoverable* loss is smaller: `vietmis_*` tables re-scrape
  from vietmis; what is truly gone is up to a day of `miniapp_appointments`,
  `patient_workflow_events`, `zalo_messages`, `scheduler_run_log`, and NocoDB edits.
- **RTO (rough, never rehearsed):** on an already-bootstrapped host (docker, repo clone,
  age key in `.sops.yaml`): **~30–60 min** — restore + image build dominate. From bare
  metal (fresh Pi/VM): **several hours** — OS + `gcp-bootstrap.sh` + backend image builds
  on aarch64 + Cloudflare tunnel handover. Treat these as estimates until a rehearsal
  produces measured numbers.

## Full restore procedure

This is the standing procedure (same as `deploy.md` → "Boot a new host — FAST"; kept in
both places deliberately — this file owns the detail).

Prereqs: bootstrapped host, repo cloned, host age key in `.sops.yaml` (re-encrypt + push
from the dev box if new).

```bash
cd ~/clinic-backend
git pull --ff-only

# Open ONE subshell with production secrets injected in-memory (no plaintext file).
# $DB_USER / $DB_API_PASSWORD / … are set inside it, and Compose interpolation works
# without --env-file. `exit` at the end drops the secrets.
sops exec-env secrets.production.env bash
# --- everything below runs inside that subshell ---
COMPOSE="docker compose -f docker-compose.prod.yml"

# 1. Postgres only — a fresh volume creates empty clinic + noco (+ legacy authentik)
#    via infra/db/init-prod-dbs.sql.
$COMPOSE up -d db && sleep 8

# 2. Create the clinic_api role BEFORE restoring. It is cluster-global — a single-DB
#    pg_dump does not contain it, but the clinic dump has GRANT … TO clinic_api lines
#    that error without it.
docker exec -i clinic_db_prod psql -U "$DB_USER" -d clinic \
  -c "CREATE USER clinic_api WITH PASSWORD '$DB_API_PASSWORD';"

# 3. Get the dumps. Local if the disk survived; else pull from R2:
docker exec clinic_backup rclone lsl r2:clinic-backups/db/daily/          # pick <date>
docker exec clinic_backup rclone copy r2:clinic-backups/db/daily/<date>/ \
  /backups/postgres/daily/<date>/
LATEST=$(ls -d backups/postgres/daily/* | sort | tail -1)

# 4. Restore into the empty DBs.
gunzip -c $LATEST/clinic.sql.gz | docker exec -i clinic_db_prod psql -U "$DB_USER" -d clinic
gunzip -c $LATEST/noco.sql.gz   | docker exec -i clinic_db_prod psql -U "$DB_USER" -d noco

# 5. MinIO images: restore a minio-data.tgz copy into ./minio-data/ if you have one,
#    else accept 404s until the crawler re-scrapes.
# 6. Zalo tokens: restore ./.secrets/ if you have it, else re-auth (npm run zalo:auth)
#    BEFORE the scheduler's first refresh attempt.

# 7. Bring everything up, then leave the secret-bearing shell.
$COMPOSE up -d
exit
```

Then run the full [verification.md](verification.md) checklist — pay special attention
to step 9 (row counts vs. the source's last numbers) and step 5 (a **successful token
refresh on boot** in scheduler logs; a `-501`/burn error here is the single most
important failure to catch).

Notes:
- Prefer the explicit `CREATE USER` above over running `db:init` around a restore —
  `db:init` is additive-idempotent but there is no reason to let it near a
  just-restored schema (`docs/dev/migration-do.md:267-269`; must-fix M1).
- Rollback economics of a host move (old host intact = trivial rollback) live in
  `docs/dev/migration-do.md` — that part stays a migration concern.

## Restore into the dev database

For the LAN-only debug stack ([dev-stack.md](dev-stack.md)) you often want a
**real, cloned** dataset rather than an empty schema. `infra/db/restore-into-dev.sh`
scripts the rehearsal procedure above but points it at an isolated **dev** DB, and
is built so it **can never target production**.

> ⚠️ **A prod dump contains REAL patient phone numbers.** Loading it into the dev
> stack is only safe because that stack runs `BUILD_MODE=debug` + notifications
> OFF (seed default) + a **full reroute** of every patient-bound send to the dev
> phone — see [dev-stack.md](dev-stack.md) "Safety properties". Never load a prod
> dump into anything that can message real patients.

### The safety guard (why it can't hit prod)

The first thing the script does after parsing args — **before any DB
connection** — is validate `DB_NAME`:

- **charset:** the name must match `^[a-z0-9_]+$` → else refuse. This runs first,
  before the denylist/shape checks, so a name that ends in `_dev` can't smuggle
  quotes/semicolons past the shape check and inject SQL into the later
  `DROP`/`CREATE`/`GRANT` statements (e.g. `x"; DROP DATABASE clinic; --_dev`).
- **denylist:** `clinic`, `noco`, `postgres`, `template0`, `template1` → refuse,
  exit non-zero.
- **shape (belt & suspenders):** the name must end with `_dev` **or** equal
  `clinic_test`; anything else (or an explicitly empty value) → refuse.

There is no flag that disables the guard. A prod / malformed name exits `3` having
touched no database. The guard is covered by `infra/db/restore-into-dev.guard.test.sh`
(runs the script under `GUARD_ONLY=1`, which exits right after the guard passes —
before any DB call — so the exit codes can be asserted without a database).

**After the dump loads**, the script re-asserts notifications **OFF** in the
restored dev DB (`UPDATE settings SET enabled=false WHERE
key_name='notifications_enabled'`). A prod dump's `settings` row carries the live
`enabled=true` value, which would otherwise overwrite `schema.sql`'s `false` seed;
forcing it off means a dev restore can never message real patients. Idempotent.

### Prerequisites

- Dev Postgres up:
  `docker compose --env-file .env.dev -f docker-compose.dev.yml up -d db`
- `psql` + `gunzip` on PATH (or run the script inside the `clinic_db_dev`
  container). `--from-r2` additionally needs `rclone` with the `r2` remote.
- A dump to load: either a local one under
  `./backups/postgres/daily/<YYYYMMDD>/clinic.sql.gz` (copy one over from the prod
  host / your rehearsal dir, or point `BACKUP_DIR` at it), or pull from R2 with
  `--from-r2`.

### Config & flags

Everything is read from env vars (documented at the top of the script):
`DB_HOST` (default `localhost`), `DB_PORT` (`5432`), `DB_NAME` (`clinic_dev`),
`DB_USER`/`DB_PASSWORD` (superuser to load as — **password from env, never
hardcoded**), `DB_API_PASSWORD` (the `clinic_api` reader-role password — a dev
placeholder by default), `BACKUP_DIR` (`./backups`), `R2_REMOTE`
(`r2:clinic-backups/db/daily`).

- `--from-r2` — fetch the newest dump from R2 via `rclone` instead of the local
  `BACKUP_DIR`.
- `--fresh` — `DROP` + `CREATE` the dev DB before loading (clean slate). Without
  it a reload simply loads the dump on top of the existing dev DB.

It creates the dev DB if absent, creates the `clinic_api` reader role if absent
(the dump's `GRANT … TO clinic_api` lines need it — same role/grants as
`backend/src/db/init.ts`), then `gunzip -c … | psql` loads the dump and re-applies
the grants. Re-runs are safe (they replace the data).

### Usage

```bash
# Newest local dump → clinic_dev
DB_NAME=clinic_dev DB_PASSWORD=… infra/db/restore-into-dev.sh

# Clean slate first
DB_NAME=clinic_dev DB_PASSWORD=… infra/db/restore-into-dev.sh --fresh

# Pull the newest dump straight from R2
DB_NAME=clinic_dev DB_PASSWORD=… infra/db/restore-into-dev.sh --from-r2
```

## Restore rehearsal — **TODO: never executed**

No restore from R2 has ever been performed end-to-end (must-fix R10). Until one is, the
off-site leg is "verified uploading", not "verified recoverable". Planned procedure —
run it quarterly, on a workstation or throwaway host, never against prod:

1. `rclone copy r2:clinic-backups/db/daily/<latest>/ ./rehearsal/` (with a read-scoped
   token from a machine that is *not* the prod host — that also proves the credentials
   work off-box).
2. `docker run -d --name rehearsal-pg -e POSTGRES_PASSWORD=x postgres:16-alpine`, create
   the `clinic_api` role, restore both dumps.
3. Verify: row counts within expectation of `verification.md` step 9; `schema_version`
   in `clinic_config` matches prod; spot-open one `raw_data` JSONB.
4. Record date + duration here (this becomes the measured RTO input) and tear down.

| Rehearsal date | Dump restored | Duration | Result |
|---|---|---|---|
| *(none yet)* | — | — | — |
