---
name: production-deployment
description: Production stack reference for clinic-backend — where backups live, how to boot a new host (fast disaster-recovery path and normal from-scratch path), deploy model, and SSH/firewall access.
---

# Production Deployment

> Status: CURRENT — verified 2026-07-21. On infra facts, this doc wins.

Steady-state reference for the clinic-backend production stack. For the one-time
GCP → DigitalOcean move see `docs/dev/migration-do.md`.

The stack is **host-agnostic**: any Debian 12 host (GCP VM, DigitalOcean droplet, bare
metal, Raspberry Pi) runs it identically. Sizing floor is **4 GB RAM** — the scheduler is
capped at 1.28 GB (Playwright/Chromium crawl) and NocoDB at 512 MB; 2 GB OOM-kills under crawl.

> **Raspberry Pi hosts — enable the memory cgroup or the caps above do nothing.** The Pi
> firmware boots the kernel with `cgroup_disable=memory` (prepended ahead of `cmdline.txt`,
> not editable — it's baked into firmware), so Docker silently discards every `mem_limit`
> (`Your kernel does not support memory limit capabilities … Limitation discarded`). Re-enable
> it by appending to `/boot/firmware/cmdline.txt` (single line — the params must stay on line 1;
> they land *after* the firmware's `cgroup_disable` and override it):
> `cgroup_enable=memory cgroup_memory=1`, then reboot. Verify: `/sys/fs/cgroup/cgroup.controllers`
> must list `memory`, and `docker exec <ctr> cat /sys/fs/cgroup/memory.max` must show the cap in
> bytes (not `max`). This is persistent (vfat boot partition, no overlayroot). clinic-0 was fixed
> 2026-07-21. Note: containers already running when you flip this keep the old (discarded) config
> until `compose up --force-recreate`.

> **Current production host (2026-07-21): clinic-0** (home server, `clinic-0` / `clinic-0`,
> aarch64, 4 GB + 6 GB swap, Vietnam egress). Migrated off the GCP VM — see `docs/dev/migration-do.md`.
> clinic-0 **auto-deploys from master** via the `clinic-deploy.timer` (every 2 min → pull →
> `make secrets-decrypt` → `make prod-deploy`; log at `~/clinic-backend/logs/auto-deploy.log`).
> Caveat: `make prod-deploy` rebuilds only `backend-{api,scheduler,zalo}` + `autoheal`. Changes to
> the `backup` container or infra (db/redis/nocodb/minio/traefik/cloudflared) are **not** auto-picked-up —
> rebuild those by hand, e.g. `docker compose -f docker-compose.prod.yml --env-file .env.production build backup && … up -d --force-recreate backup`.

---

## Stack

```
Internet → Cloudflare edge (HTTPS)
         → Cloudflare Tunnel (cloudflared, dials OUT — no inbound ports needed)
         → Traefik :80 (routes by Host header + path prefix)
         → service container
```

TLS terminates at Cloudflare; all internal traffic is plain HTTP. Because cloudflared
dials out, **the host needs no inbound ports** for public traffic — moving hosts never
touches DNS.

### Containers (`docker-compose.prod.yml`)

| Container | Image | Role |
|---|---|---|
| `clinic_db_prod` | postgres:16-alpine | Primary DB — `clinic` + `noco` databases |
| `clinic_redis` | redis:7-alpine | 5-min clinic-config cache for backend-api |
| `clinic_nocodb_prod` | nocodb/nocodb | Data-grid UI for nurses — own login |
| `clinic_minio_prod` | minio/minio | Object storage (patient images) — own login |
| `clinic_traefik` | traefik:v3 | Reverse proxy — routes by Host + path, reads Docker labels |
| `clinic_cloudflared` | cloudflare/cloudflared | Tunnel agent — dials out to Cloudflare edge |
| `clinic_backend_api` | local build | Public API for the Zalo mini app |
| `clinic_backend_scheduler` | local build | Cron jobs + Playwright crawler + Zalo token refresh |
| `clinic_backup` | local build | Nightly Postgres dump → local rotation + Cloudflare R2 |
| `clinic_autoheal` | willfarrell/autoheal | Restarts `backend-scheduler` when its healthcheck flips unhealthy |

`backend-zalo` is built but disabled (`profiles: [disabled]`). Authentik/OIDC was removed.

### Routes

| URL | Service | Auth |
|---|---|---|
| `pk.DOMAIN` | NocoDB | NocoDB login (`ADMIN_USER` / `ADMIN_PASSWORD`) |
| `pk.DOMAIN/miniapp/*` | Backend API | Public (Zalo mini app) — Traefik strips `/miniapp` |
| `pks3.DOMAIN` | MinIO S3 API | MinIO credentials |
| Traefik dashboard | SSH tunnel only (`ssh -L 8080:localhost:8080 <host>`) | Basic auth (`TRAEFIK_DASHBOARD_AUTH`) |

---

## Where the backups live

**Postgres — the only stateful data that is actively backed up.** MinIO images are
re-scrapable from vietmis and are *not* in the backup job.

| Copy | Location | Retention |
|---|---|---|
| Local (fast restore) | `<repo>/backups/postgres/daily/YYYYMMDD/{clinic,noco}.sql.gz` | 7 daily + monthly-on-the-1st (90 d) |
| Local monthly | `<repo>/backups/postgres/monthly/YYYYMM/` | 90 d |
| Off-site (disaster) | Cloudflare **R2** `r2:clinic-backups/db/daily/YYYYMMDD/` and `.../weekly/YYYY-Www/` | R2 lifecycle: daily 30 d, weekly 84 d |

> **R2 upload history:** the R2 leg failed `AccessDenied 403` on every run until
> **2026-07-21**, when it was fixed (object-scoped token + `RCLONE_CONFIG_R2_NO_CHECK_BUCKET`
> + monthly-dir creation — see `docs/dev/migration-do.md` → cutover item 3; verified daily +
> weekly objects landing in `r2:clinic-backups/db/`). There are **no R2 copies from before
> that date** — do not expect historical off-site dumps. A restore rehearsal from R2 has not
> been done yet (tracked in `docs/dev/must-fix.md` R10).

- **Cadence:** nightly **23:00 VN** (crond inside `clinic_backup`).
- **Typical sizes:** `clinic.sql.gz` ~2.5 MB, `noco.sql.gz` ~80 KB.
- **Manual trigger:** `make prod-backup-now`.
- The script never deletes from R2 — R2 retention is enforced by bucket lifecycle rules.
- ⚠ The `clinic-backend_backup_data` Docker **volume** is misleading legacy state — ignore
  it. The authoritative dumps are the host bind-mount path above.

Inspect what's in R2:
```bash
docker exec clinic_backup rclone lsl r2:clinic-backups/db/daily/
```

---

## Boot a new host — FAST (disaster recovery from backup)

Host died / rebuilding. Goal: prod back up from the latest dump, **no fresh crawl**.
Assumes the host is already bootstrapped (`gcp-bootstrap.sh`) with the repo cloned and an
age key registered in `.sops.yaml` — see [host prerequisites](#host-prerequisites).

```bash
cd ~/clinic-backend
git pull --ff-only
make secrets-decrypt                 # writes .env.production
source .env.production
COMPOSE="docker compose -f docker-compose.prod.yml --env-file .env.production"

# 1. Postgres only — fresh volume creates empty clinic + noco + authentik.
$COMPOSE up -d db && sleep 8

# 2. Create the clinic_api role BEFORE restore (the clinic dump grants to it,
#    and a single-DB pg_dump does not carry cluster-global roles).
docker exec -i clinic_db_prod psql -U "$DB_USER" -d clinic \
  -c "CREATE USER clinic_api WITH PASSWORD '$DB_API_PASSWORD';"

# 3. Pull the latest dumps from R2 and restore.
LATEST=$(docker exec clinic_backup sh -c 'ls -d /backups/postgres/daily/* 2>/dev/null | sort | tail -1' | xargs basename)
# (or grab from R2: docker exec clinic_backup rclone copy r2:clinic-backups/db/daily/<date>/ /backups/postgres/daily/<date>/)
gunzip -c backups/postgres/daily/$LATEST/clinic.sql.gz | docker exec -i clinic_db_prod psql -U "$DB_USER" -d clinic
gunzip -c backups/postgres/daily/$LATEST/noco.sql.gz   | docker exec -i clinic_db_prod psql -U "$DB_USER" -d noco

# 4. Bring the full stack up.
$COMPOSE up -d
```

- **MinIO images:** if `./minio-data/` was lost, either restore a `minio-data.tgz` copy or
  let the crawler re-scrape over time (attachment URLs 404 until then).
- **Zalo tokens (`./.secrets/`):** if lost, re-auth with `npm run zalo:auth` and drop the
  fresh token file into `./.secrets/` before the scheduler's next refresh.
- Validate with `make prod-healthcheck-now`.

---

## Boot a new host — NORMAL (from scratch, no restore)

Brand-new deployment with **no existing data** — builds the schema and crawls all data
fresh. Slower (full Playwright migration) but self-contained.

### Host prerequisites

```bash
scp infra/scripts/gcp-bootstrap.sh <host>:/tmp/
ssh <host> 'bash /tmp/gcp-bootstrap.sh'
```
Installs docker + compose, sops, age, postgresql-client, a 2 GB swapfile, and prints the
host's **age public key**. Then (operator, in order):
1. Add the printed age key to `.sops.yaml` on the dev box → `make secrets-encrypt` → push.
2. Install a GitHub read-only deploy key; `git clone github-clinic:VAD37/clinic-backend.git ~/clinic-backend`.
3. Install Tailscale, join the tailnet.

### Cloudflare Tunnel (one-time, per tunnel)

1. Cloudflare **Zero Trust → Networks → Tunnels → Create a tunnel**, connector = Cloudflared.
2. Copy the tunnel token → `.env.production` `CF_TUNNEL_TOKEN`.
3. In **Public Hostnames**, point each at `http://traefik:80`:
   - `pk.DOMAIN` — NocoDB + miniapp API
   - `pks3.DOMAIN` — MinIO S3 API

> Reusing an existing tunnel token on a new host just moves the connector — no dashboard
> change needed (this is how the GCP → DO cutover hands over).

### Configure + start

```bash
cd ~/clinic-backend
cp .env.example.prod .env.production   # (or: make secrets-decrypt if the SOPS file is set up)
# fill in every value; pre-generate:
#   NC_AUTH_JWT_SECRET     → openssl rand -hex 32
#   TRAEFIK_DASHBOARD_AUTH → htpasswd -nb admin <pw>   (replace each $ with $$)
make prod-setup
```
`make prod-setup` runs: `npm install` → build images → `up -d` → wait for Postgres →
`db:init` (creates the `clinic` schema + `clinic_api` role) → NocoDB bootstrap.

### Initial data load (from-scratch only — skip for disaster recovery)

Full Playwright crawl of all patients + prescriptions from vietmis. Long-running; needs
`VIETMIS_USER` / `VIETMIS_PASS`. Run the `migrate:*` scripts (exact names in
`CLAUDE.md` → Backend npm scripts):
```bash
cd backend
npm run migrate:patients
npm run migrate:prescriptions
npm run migrate:medicines
```
In a prod container there is no `src/`/`tsx` — run these from a workstation against the
prod DB (SSH tunnel), or invoke the compiled `node dist/...` equivalent.

---

## Deploy model (steady state)

**GitHub-pull, server is read-only.** A systemd timer polls `origin/master` every 2 min
and redeploys on change. The server cannot push back.

- `infra/systemd/clinic-deploy.timer` → `clinic-deploy.service` → `infra/scripts/auto-deploy.sh`
- `auto-deploy.sh`: `git pull --ff-only` → `make secrets-decrypt` → `make prod-deploy`.
- Logs: `<repo>/logs/auto-deploy.log`.

Install the timer:
```bash
sudo cp ~/clinic-backend/infra/systemd/clinic-deploy.* /etc/systemd/system/
mkdir -p ~/.local/bin
ln -sfn ~/clinic-backend/infra/scripts/auto-deploy.sh ~/.local/bin/clinic-auto-deploy.sh
sudo systemctl daemon-reload && sudo systemctl enable --now clinic-deploy.timer
```

**All config / schedule / secret changes go through the repo — never edit files on the
host** (the next pull clobbers them). Cron schedules are baked into `scheduler.ts`;
changing one = code change + commit + redeploy. Only `notifications_enabled` and work
hours stay live-editable in NocoDB.

### Manual ops (make targets that actually exist)

```bash
make prod-deploy           # rebuild + restart backend-zalo, backend-scheduler, backend-api, autoheal
make prod-deploy-api       # rebuild + restart backend-api only
make prod-cache-bust       # DEL clinic:config:v1 in Redis (force config re-read)
make prod-backup-now       # run the Postgres backup immediately
make prod-healthcheck-now  # run the daily health report now (append --force-email to smoke-test SMTP)
make secrets-edit          # edit secrets.production.env in place (sops)
```
There is **no** `make prod-up/down/logs`. Use raw compose:
```bash
COMPOSE="docker compose -f docker-compose.prod.yml --env-file .env.production"
$COMPOSE ps
$COMPOSE logs -f backend-scheduler
$COMPOSE up -d      /  $COMPOSE down
```

---

## SSH access & firewall

- **SSH is key-based**, `IdentitiesOnly yes`. Access is gated by which machine holds the
  private key. Alias in `~/.ssh/config` (`clinic-0` for the current clinic-0 host; the old
  `clinic-0` alias points at the stopped GCP VM and is dead).
- **Host firewall — critical.** Compose binds Postgres `5432`, NocoDB `8010`, MinIO
  `9000/9001` to `0.0.0.0` for Tailscale reach. The host firewall MUST block these from the
  public internet:
  - Inbound: **`22` from your admin IP only**. Nothing else public.
  - Cloudflare tunnel is outbound — needs no inbound rule.
- **Direct DB / NocoDB / MinIO** access is over **Tailscale** (`100.x` addresses), never
  public ports.
- **Traefik dashboard** is not routed — SSH port-forward only:
  ```bash
  ssh -L 8080:localhost:8080 <host>   # then http://localhost:8080/dashboard/
  ```

---

## Adding a new env var for production

1. Add to `backend/src/shared/config.ts` (the only place `process.env` is read).
2. Add to `.env.example.prod` with a description.
3. Add to the relevant service's `environment:` block in `docker-compose.prod.yml`
   (or rely on `env_file: .env.production` if the name matches exactly).
4. Set the value in `.env.production` → `make secrets-encrypt` → commit the encrypted file.

---

## Schema changes

**`backend/src/db/schema.sql` is the DDL source of truth**; `npm run db:init`
(`backend/src/db/init.ts`) applies it. Know exactly what `db:init` does on a
**populated** DB before running it there:

- Ensures the database exists (`CREATE DATABASE` only if missing).
- Applies `schema.sql` wholesale — every statement is `CREATE TABLE IF NOT EXISTS` /
  `CREATE INDEX IF NOT EXISTS` / a guarded `ADD CONSTRAINT` / `ON CONFLICT DO NOTHING`.
  It is **additive-idempotent, never destructive**: no `DROP`, no `ALTER` of existing
  columns, no data rewrites.
- Seeds `clinic_config` + `settings` from `config/seed-data.json` with
  `ON CONFLICT DO NOTHING` — operator-edited values are never overwritten (the one
  exception: `schema_version` is upserted to the file's version).
- Ensures the MinIO bucket and the `clinic_api` role + grants (idempotent).

**The trap:** because tables are created `IF NOT EXISTS`, editing an **existing** table's
definition in `schema.sql` (new column, type change, new CHECK) does **nothing** on a
populated DB — the statement no-ops. Only brand-new tables/indexes actually appear.
`db:init` is therefore safe but *insufficient* for evolving a live schema (must-fix M1).

**Policy until a migration tool exists** — a schema change ships as:

1. Edit `schema.sql` so fresh installs and `clinic_test` get the new shape
   (bump `schema_version`).
2. Write the equivalent **idempotent** SQL for the live DB
   (`ALTER TABLE … ADD COLUMN IF NOT EXISTS …`, `CREATE INDEX IF NOT EXISTS …`) and put
   it in the PR description.
3. Apply on prod, in this order:
   ```bash
   make prod-backup-now                                  # dump BEFORE touching the schema
   docker exec -i clinic_db_prod psql -U "$DB_USER" -d clinic   # paste the idempotent SQL
   ```
   Merge the code that *uses* the new shape only after the SQL is applied (the DB must
   always be ahead of, or equal to, the code — auto-deploy gives you no ordering
   otherwise).
4. Run the [verification.md](verification.md) checklist; for new tables also confirm
   `clinic_api` grants (the default-privileges grant covers new tables automatically,
   but INSERT/UPDATE grants are per-table — see `init.ts:ensureReaderUser`).

Around a **restore**, don't run `db:init` at all — create the `clinic_api` role
explicitly instead ([backup-restore.md](backup-restore.md)).

---

## Rolling back a bad deploy

Merging to `master` is deploying: the timer pulls within ~2 min. The reverse gear:

1. **Revert, don't rewrite:**
   ```bash
   git revert <bad-sha>            # or a range; on master
   git push
   ```
   Within ~2 min the timer runs `git pull --ff-only` → `make secrets-decrypt` →
   `make prod-deploy`. Never force-push master — the server pulls `--ff-only` and a
   rewritten history **silently stops all future deploys** (the pull fails, the timer
   keeps ticking, nothing updates).

2. **Stop the bleeding first, if needed** (bad deploy actively doing damage):
   ```bash
   sudo systemctl stop clinic-deploy.timer     # pause auto-deploy
   docker stop clinic_backend_scheduler        # e.g. halt outbound sends/crawls
   ```
   Re-enable with `sudo systemctl start clinic-deploy.timer` after the revert lands.

3. **Verify what is actually running** (a failed build mid-`prod-deploy` leaves the
   *old* containers running on the *new* checkout — half-deployed):
   ```bash
   git -C ~/clinic-backend rev-parse --short HEAD          # what the checkout says
   tail -30 ~/clinic-backend/logs/auto-deploy.log          # did build/up succeed?
   docker ps --format '{{.Names}}\t{{.Status}}'            # restart times line up?
   docker inspect --format '{{.Created}}' clinic_backend_api clinic_backend_scheduler
   ```
   Container `Created` older than the last deploy log entry ⇒ that container still runs
   the previous image. Then run [verification.md](verification.md).

4. **Manual rebuild fallback** — timer broken or you can't wait:
   ```bash
   cd ~/clinic-backend && git pull --ff-only && make secrets-decrypt && make prod-deploy
   ```
   Remember `make prod-deploy` only covers `backend-*` + autoheal; infra/backup
   containers need manual compose commands (top of this file).

5. **When a code revert is NOT enough — restore from backup instead**
   ([backup-restore.md](backup-restore.md)):
   - the bad deploy **wrote bad data** (corrupt upserts, wrong workflow events) —
     reverting code does not un-write rows;
   - a schema change was applied that the old code can't run against and no reverse SQL
     exists;
   - the host itself wedged mid-deploy (the VM has OOM-wedged during an auto-deploy
     before — must-fix M2 context) and the DB is suspect.
   Expect to lose writes since the last nightly dump (RPO 24 h) — weigh that against
   the damage.

**Gate before merging to master** (there is no staging — must-fix M6): green
`npx tsc --noEmit` + `npm test`, and run the [verification.md](verification.md)
checklist against prod right after the deploy lands.
