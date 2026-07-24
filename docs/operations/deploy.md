---
name: production-deployment
description: Production stack reference for clinic-backend — where backups live, how to boot a new host (fast disaster-recovery path and normal from-scratch path), deploy model, and SSH/firewall access.
---

# Production Deployment

> Status: CURRENT — verified 2026-07-21. On infra facts, this doc wins.

Steady-state reference for the clinic-backend production stack. For historical
infrastructure migration notes see `docs/dev/migration-do.md`.

The stack is **host-agnostic**: any Debian 12 host (cloud VM, dedicated server, or bare
metal) runs it identically. Sizing floor is **4 GB RAM** — the scheduler is
capped at 1.28 GB (Playwright/Chromium crawl) and NocoDB at 512 MB; 2 GB OOM-kills under crawl.

> **On some minimal / embedded Linux kernels, enable the memory cgroup or the caps above do
> nothing.** Certain kernels boot with the memory cgroup controller disabled, so Docker
> silently discards every `mem_limit`
> (`Your kernel does not support memory limit capabilities … Limitation discarded`). Check
> `/sys/fs/cgroup/cgroup.controllers` — it must list `memory` — and consult your distro's docs
> for enabling the cgroup at the kernel/bootloader level, then reboot. Verify with
> `docker exec <ctr> cat /sys/fs/cgroup/memory.max`, which must show the cap in
> bytes (not `max`). Note: containers already running when you flip this keep the old (discarded) config
> until `compose up --force-recreate`.

> **Production host:** the remote production server, reached via the local SSH config alias
> `clinic-0` (e.g. `ssh clinic-0`). The operator keeps a private `~/.ssh/config` entry mapping
> `clinic-0` to the actual host — this repo never names it.
> The host **auto-deploys from master** via the `clinic-deploy.timer` (every 2 min → pull →
> `make prod-deploy`; log at `~/clinic-backend/logs/auto-deploy.log`).
> Caveat: `make prod-deploy` rebuilds only `backend-{api,scheduler,zalo}` + `autoheal`. Changes to
> the `backup` container or infra (db/redis/nocodb/minio/traefik/cloudflared) are **not** auto-picked-up —
> rebuild those by hand, e.g. `make prod-run CMD='docker compose -f docker-compose.prod.yml build backup && docker compose -f docker-compose.prod.yml up -d --force-recreate backup'`.

> **Secrets never touch disk.** Every command that needs production secrets is wrapped in
> `sops exec-env secrets.production.env '<cmd>'`, which decrypts in-memory and injects the
> values into the child process environment; Compose reads them for `${VAR}` interpolation
> and for the null-valued `environment:` pass-through keys (the `x-backend-env` anchor in
> `docker-compose.prod.yml`). There is **no `make secrets-decrypt`** and **no plaintext
> `.env.production` on the host** — that lingering-secrets-file practice was removed. The
> Makefile wraps this for you (`make prod-deploy`, `prod-setup`, `prod-up/down`); for ad-hoc
> commands use `make prod-run CMD='…'`.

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
| `nocodb.DOMAIN` | NocoDB | NocoDB login (`ADMIN_USER` / `ADMIN_PASSWORD`) |
| `nocodb.DOMAIN/miniapp/*` | Backend API | Public (Zalo mini app) — Traefik strips `/miniapp` |
| `s3.DOMAIN` | MinIO S3 API | MinIO credentials |
| Traefik dashboard | SSH tunnel only (`ssh -L 8080:localhost:8080 clinic-0`) | Basic auth (`TRAEFIK_DASHBOARD_AUTH`) |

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

# Open ONE subshell with production secrets injected in-memory (no plaintext file).
# Inside it, $DB_USER / $DB_API_PASSWORD / … are set and Compose interpolation works
# without --env-file. `exit` drops the secrets when you're done.
sops exec-env secrets.production.env bash
# --- everything below runs inside that subshell ---
COMPOSE="docker compose -f docker-compose.prod.yml"

# 1. Postgres only — fresh volume creates empty clinic + noco.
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

# 4. Bring the full stack up, then leave the secret-bearing shell.
$COMPOSE up -d
exit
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
scp infra/scripts/gcp-bootstrap.sh clinic-0:/tmp/
ssh clinic-0 'bash /tmp/gcp-bootstrap.sh'
```
Installs docker + compose, sops, age, postgresql-client, a 2 GB swapfile, and prints the
host's **age public key**. Then (operator, in order):
1. Add the printed age key to `.sops.yaml` on the dev box → `make secrets-encrypt` → push.
2. Install a GitHub read-only deploy key; `git clone <deploy-key-remote>:<org>/clinic-backend.git ~/clinic-backend`.
3. Join the private mesh network used for internal (non-public) access to DB/NocoDB/MinIO.

### Cloudflare Tunnel (one-time, per tunnel)

1. Cloudflare **Zero Trust → Networks → Tunnels → Create a tunnel**, connector = Cloudflared.
2. Copy the tunnel token → `.env.production` `CF_TUNNEL_TOKEN`.
3. In **Public Hostnames**, point each at `http://traefik:80`:
   - `nocodb.DOMAIN` — NocoDB + miniapp API
   - `s3.DOMAIN` — MinIO S3 API

> Reusing an existing tunnel token on a new host just moves the connector — no dashboard
> change needed (this is how a host-to-host cutover hands over).

### Configure + start

```bash
cd ~/clinic-backend
# First host ever: author secrets locally, then `make secrets-encrypt` and commit.
# If the encrypted secrets.production.env is already in the repo (normal case), you
# only need this host's age key registered (see host prerequisites) — no plaintext file.
cp .env.example .env.production         # only when authoring secrets for the first time
# fill in every value; pre-generate:
#   NC_AUTH_JWT_SECRET     → openssl rand -hex 32
#   TRAEFIK_DASHBOARD_AUTH → htpasswd -nb admin <pw>   (replace each $ with $$)
# then: make secrets-encrypt && rm .env.production   # never leave plaintext on disk
make prod-setup                          # wraps every step in sops exec-env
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
- `auto-deploy.sh`: `git pull --ff-only` → `rm -f .env.production` (purge any stale plaintext) →
  `make prod-deploy` (secrets injected in-memory via `sops exec-env`; needs the host's age key
  at `$SOPS_AGE_KEY_FILE`, exported by the script).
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
make prod-up               # sops exec-env → docker compose up -d (full stack)
make prod-down             # sops exec-env → docker compose down
make secrets-edit          # edit secrets.production.env in place (sops)
make prod-run CMD='…'      # run any command with secrets injected in-memory
```
For read-only compose commands (no secrets needed for interpolation of a plain `ps`/`logs`,
but harmless to inject) use `make prod-run`:
```bash
make prod-run CMD='docker compose -f docker-compose.prod.yml ps'
make prod-run CMD='docker compose -f docker-compose.prod.yml logs -f backend-scheduler'
```

---

## SSH access & firewall

- **SSH is key-based**, `IdentitiesOnly yes`. Access is gated by which machine holds the
  private key. The operator keeps a private `~/.ssh/config` entry named `clinic-0` for the
  current production host; the repo never names the real host. Aliases pointing at retired
  hosts from past infrastructure are dead.
- **Host firewall — critical.** Compose binds Postgres `5432`, NocoDB `8010`, MinIO
  `9000/9001` to `0.0.0.0` for reach over the private mesh network. The host firewall MUST
  block these from the public internet:
  - Inbound: **`22` from your admin IP only**. Nothing else public.
  - Cloudflare tunnel is outbound — needs no inbound rule.
- **Direct DB / NocoDB / MinIO** access is over the **private mesh network** (not public
  ports).
- **Traefik dashboard** is not routed — SSH port-forward only:
  ```bash
  ssh -L 8080:localhost:8080 clinic-0   # then http://localhost:8080/dashboard/
  ```

---

## Adding a new env var for production

1. Add to `backend/src/shared/config.ts` (the only place `process.env` is read).
2. Add to `.env.example` with a description.
3. Add the key (null value = pass-through) to the `x-backend-env` anchor in
   `docker-compose.prod.yml` so all three backend containers receive it, **or** set it on a
   specific service's `environment:` block if it should not be global. There is no
   `env_file:` any more — every backend var is forwarded from the SOPS-injected process env.
4. Set the value in `.env.production` → `make secrets-encrypt` → commit the encrypted file →
   `rm .env.production`.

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

## Rollback

> Status: CURRENT — verified 2026-07-22. Merging to `master` **is** deploying: the
> `clinic-deploy.timer` pulls and redeploys within ~2 min (see
> [Deploy model](#deploy-model-steady-state)). There is no staging and no manual
> approval gate (must-fix M2/M6) — the reverse gear is code, not a console button.

Host-side commands are marked **[clinic-0]** — run on the prod host over SSH (`ssh clinic-0`)
and require operator approval each time. Everything else runs from a dev box.

### 1. Bad commit on master → revert forward

Never rewrite master history. The server pulls `--ff-only`, so a force-push makes that
pull fail silently and **every future deploy stops** (the timer keeps ticking, nothing
lands). Revert instead:

```bash
git checkout master && git pull --ff-only
git revert <bad-sha>          # or a range: git revert <old-sha>..<new-sha>
git push                      # onto master
```

Within ~2 min the timer runs `git pull --ff-only` → `make prod-deploy` (secrets injected
in-memory via `sops exec-env`), and the revert is live. Confirm it landed with step 3. If the revert
itself is urgent and you cannot wait for the cycle, also run the manual rebuild (step 4).

### 2. Stop the bleeding — pause the auto-pull timer  [clinic-0]

When a bad deploy is actively doing damage and you need it to stop re-applying while you
fix forward:

```bash
sudo systemctl stop clinic-deploy.timer       # halt the next 2-min cycle
sudo systemctl disable clinic-deploy.timer    # also stop it re-arming on reboot (durable pause)
docker stop clinic_backend_scheduler          # optional: halt outbound sends / crawls now
```

Resume once the fix is on master and you are ready to accept deploys again:

```bash
sudo systemctl enable --now clinic-deploy.timer   # re-arm + start; the next cycle pulls the fix
docker start clinic_backend_scheduler             # only if you stopped it
```

While the timer is paused, master does **not** deploy — land the fix on master first,
then re-enable, or use the manual rebuild in step 4.

### 3. Tell what is actually running (old vs half-deployed)

A build that fails mid-`make prod-deploy` leaves the **old** containers running on the
**new** checkout — HEAD moved, the running image did not. Distinguish:  [clinic-0]

```bash
tail -30 ~/clinic-backend/logs/auto-deploy.log                 # last pull result + did build/up succeed?
git -C ~/clinic-backend rev-parse --short HEAD                 # what the checkout is on
docker ps --format '{{.Names}}\t{{.Status}}\t{{.CreatedAt}}'   # restart / create times
docker inspect --format '{{.Created}}' clinic_backend_api clinic_backend_scheduler
```

- Container `Created` **older** than the last successful deploy-log entry ⇒ that
  container is still the previous image (build failed — read the full log).
- Then run the full [verification.md](verification.md) checklist (`/health`,
  `/health/report`, container + public-route checks) to confirm end-to-end state.

### 4. Manual rebuild fallback  [clinic-0]

Timer paused or broken, or you cannot wait for the 2-min cycle:

```bash
cd ~/clinic-backend && git pull --ff-only && make prod-deploy
```

### 5. Rolling back infra containers is a manual host op  [clinic-0]

`make prod-deploy` (and therefore auto-deploy) rebuilds **only** `backend-{api,scheduler,zalo}`
+ `autoheal`. The infra containers — **db, redis, nocodb, minio, traefik, cloudflared,
backup** — are never touched by a deploy, so reverting a change to any of them is a hand
operation on the host even after the code revert lands:

```bash
make prod-run CMD='docker compose -f docker-compose.prod.yml build <service> && docker compose -f docker-compose.prod.yml up -d --force-recreate <service>'
```

### 6. When a code revert is NOT enough — restore from backup

Reverting code does not un-write rows. Go to [backup-restore.md](backup-restore.md)
(RPO 24 h — expect to lose writes since the last nightly dump) when:

- the bad deploy **wrote bad data** (corrupt upserts, wrong workflow events);
- a schema change was applied that the reverted code can't run against and no reverse SQL
  exists (see [Schema changes](#schema-changes));
- the host itself wedged mid-deploy (the host has OOM-wedged during an auto-deploy before —
  must-fix M2) and the DB is suspect.

### The merge gate

There is no staging (must-fix M6), so `dev` is the gate. **Only merge `dev` → `master`
after the [verification.md](verification.md) checklist passes on `dev`** — green
`npx tsc --noEmit` + `npm test`, plus the health / public-route checks against a
dev-deployed build. Because the merge auto-deploys to prod within ~2 min, re-running the
[verification.md](verification.md) checklist against prod right after the deploy lands is
mandatory, not optional.
