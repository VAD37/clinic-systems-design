---
name: migration-gcp-to-do
description: One-time runbook to migrate the clinic-backend production stack from the GCP VM to a DigitalOcean droplet. Backup inventory, pre-flight, maintenance-window cutover, validation, rollback.
---

# Migration runbook — GCP → DigitalOcean

> Status: HISTORICAL — one-time runbook. The actual 2026-07-21 migration went to a **different host** (not DigitalOcean; see the outcome note below); retained as the generic host-move procedure.

One-time move of the whole production stack from the previous cloud VM to a
DigitalOcean droplet. It is a **lift-and-shift**: same `docker-compose.prod.yml`,
same images, same Cloudflare Tunnel token and hostnames, same SOPS/git-pull deploy.
Only the host and its IP change.

> Read `../operations/deploy.md` first for the steady-state stack + boot procedures.
> This file is the migration overlay on top of that.

> **Actual outcome (2026-07-21):** the live migration went to a small home-hosted server
> (residential egress, non-cloud), not DigitalOcean — this DO runbook is retained as the
> generic host-move procedure. The new host is now serving prod (all containers healthy,
> DB+MinIO restored, crawler working headless). Cutover items:
> 1. ✅ **Zalo re-auth done** — fresh token pair from API Explorer accepted; access token valid, refresh_token rotating on boot.
> 2. ✅ **Old cloud VM stopped** (2026-07-21) — old host killed; no more split-brain risk on the Cloudflare tunnel. The new host is the sole prod host.
> 3. ✅ **R2 off-site backup fixed** (2026-07-21) — root cause was two-fold: object-scoped R&W token can't do rclone's bucket pre-check (→ `RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true`), and `backup.sh` aborted at the monthly-rotation `find` on a fresh host before the upload ran (→ `mkdir -p …/monthly` up front). Verified: daily + weekly objects land in `r2:clinic-backups/db/`.
> 4. ✅ **New host auto-deploy installed** (2026-07-21) — `clinic-deploy.timer` enabled, fires every 2 min. Note: `make prod-deploy` only rebuilds `backend-*` + `autoheal`; `backup`/infra changes need a manual `docker compose build`.

---

## Locked decisions

| Question | Choice | Why |
|---|---|---|
| Droplet | **4 GB / 2 vCPU, SGP1** (80 GB SSD) | Scheduler alone is capped at 1.28 GB; NocoDB 512 MB. 2 GB OOM-kills under crawl. SGP1 = closest region to Vietnam. |
| Database | **Self-hosted Postgres in compose** | Exact parity, keeps the R2 backup container + `clinic_api` split, zero code change. |
| Cutover | **Maintenance window** (~30–60 min hard downtime) | GCP goes fully down before DO comes up → zero risk of two schedulers both burning the single-use Zalo refresh token; tunnel hands over with no CF dashboard change. |
| Zalo geo-block | **Status-quo** | DO Singapore egress is still non-Vietnam → `graph.zalo.me` `-501` persists, same as today. Out of scope here. |

---

## Data inventory — what must survive the move

| Item | On GCP host | Capture | Restore on DO | Notes |
|---|---|---|---|---|
| Postgres `clinic` + `noco` | `pg_dump` | `make prod-backup-now` → `backups/postgres/daily/<date>/*.sql.gz` | see [Restore Postgres](#restore-postgres) | ⚠ **R2 upload is broken (403, never succeeded)** — effective copies today = **local + your PC only**. Fix R2 (below) before decommissioning GCP. |
| MinIO patient images | `./minio-data/` bind mount | `tar czf minio-data.tgz minio-data/` | extract into `./minio-data/` before `up` | Re-scrapable from vietmis but slow — copy it. Its size settles the 40 GB disk question. |
| **Zalo tokens** + vietmis login | `./.secrets/` | **only after GCP scheduler stopped** (window) | extract into `./.secrets/` before starting DO scheduler | Refresh token is single-use — a live GCP refresh would stale any early copy. |
| vietmis session cache | `cache_data` vol → `/data/cache/.vietmis-session.json` | optional | optional | Re-login regenerates it; skip is fine. |
| `nocodb_data` vol | docker vol | optional / skip | — | Real NocoDB metadata is in the `noco` DB dump. |
| `.env.production` | SOPS `secrets.production.env` (committed) | already in git | injected in-memory via `sops exec-env` (needs the new host's age key) — never written to disk | No manual copy — it rides the repo. |
| Cloudflare tunnel | `CF_TUNNEL_TOKEN` in secrets | reuse as-is | rides the secrets | Same token → DO connector reconnects, no CF change. |

---

## New host — SSH & firewall model

Replicates today's model ("allow SSH based on current machine" = your PC holds the key).

- **SSH:** key-based, `IdentitiesOnly yes`. Add your existing public key (the one matching
  your deploy key) to the droplet at creation. New alias `new-host` in `~/.ssh/config`.
- **DO Cloud Firewall — do not skip.** Compose binds Postgres `5432`, NocoDB `8010`,
  MinIO `9000/9001` to `0.0.0.0`. On GCP those were shielded by the GCP firewall; on DO
  they are **public** unless a Cloud Firewall blocks them.
  - Inbound: **`22` from your current IP only**. Nothing else.
  - The Cloudflare tunnel is **outbound** — needs no inbound rule.
- **Direct DB / NocoDB / MinIO access:** via **Tailscale** on the droplet (same as today),
  never public ports.

```
# ~/.ssh/config  (add after cutover, once the droplet IP is known)
Host new-host
  HostName <droplet-ip>
  User deploy
  IdentityFile ~/.ssh/id_ed25519_deploy
  IdentitiesOnly yes
```

---

## Phase A — pre-flight (GCP stays live, zero downtime)

Do all of this in the 1–2 days before the window. GCP keeps serving throughout.

1. **Provision droplet** — Debian 12, 4 GB / 2 vCPU, SGP1. Add your SSH key. Attach a
   Cloud Firewall (inbound `22` from your IP only).
2. **Bootstrap the host:**
   ```bash
   scp infra/scripts/gcp-bootstrap.sh new-host:/tmp/
   ssh new-host 'bash /tmp/gcp-bootstrap.sh'
   ```
   Installs docker + compose, sops, age, postgresql-client, a 2 GB swapfile, and
   **prints the droplet's age public key**. (The script is Debian-12-generic — the
   "gcp" name is historical; it runs unchanged on a DO Debian droplet.)
3. **Register the age recipient** (on this dev box): add the printed key to `.sops.yaml`
   under the existing recipients, then:
   ```bash
   make secrets-encrypt      # re-encrypt for the new recipient
   git commit -am "chore(sops): add DO droplet age recipient" && git push
   ```
4. **GitHub deploy key + clone** on the droplet: install a read-only deploy key, set the
   `github-clinic` SSH alias, then `git clone github-clinic:VAD37/clinic-backend.git ~/clinic-backend`.
5. **Install Tailscale** on the droplet, join the tailnet.
6. **Install the auto-deploy timer** (but leave it disabled until after cutover, so it
   can't redeploy mid-migration):
   ```bash
   sudo cp ~/clinic-backend/infra/systemd/clinic-deploy.* /etc/systemd/system/
   mkdir -p ~/.local/bin
   ln -sfn ~/clinic-backend/infra/scripts/auto-deploy.sh ~/.local/bin/clinic-auto-deploy.sh
   sudo systemctl daemon-reload
   # do NOT enable clinic-deploy.timer yet
   ```
7. **Dry run** (proves the box builds + restores before the window):
   ```bash
   ssh new-host
   cd ~/clinic-backend
   # restore YESTERDAY's dump from R2 into a throwaway boot — see Restore Postgres.
   # Secrets are injected in-memory (no plaintext file); one subshell for the lot:
   sops exec-env secrets.production.env bash
   COMPOSE="docker compose -f docker-compose.prod.yml"
   # bring the stack up WITHOUT cloudflared so it can't steal live traffic:
   $COMPOSE up -d db redis minio nocodb traefik backend-api backend-scheduler backup autoheal
   # smoke test locally over the tailnet, then tear down:
   $COMPOSE down
   exit
   ```
   A clean dry run means the window is just "restore fresh data + start".

---

## Fix R2 off-site backup (do during Phase A)

The nightly R2 upload has been failing `AccessDenied 403` on every run (0 successes,
hundreds of errors) — the token is rejected. Local dumps are fine; **there is currently no
working off-site copy.** The new DO host inherits the same broken token via secrets, so fix
it now, before decommissioning GCP.

1. **Cloudflare dashboard → R2**: confirm bucket **`clinic-backups`** exists (create it if
   not). Set lifecycle rules per `infra/backup/README`: `daily/` delete after 30 d,
   `weekly/` after 84 d.
2. **R2 → Manage R2 API Tokens → Create token**: permission **Object Read & Write**, scoped
   to `clinic-backups` (or all buckets). Copy the **Access Key ID** + **Secret**.
3. Confirm the **Account ID** matches the endpoint in use
   (`https://<account-id>.r2.cloudflarestorage.com`).
4. Update `.env.production`: `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and `CF_ACCOUNT_ID`
   if it changed → `make secrets-encrypt` → `rm .env.production` → commit → push.
5. **Recreate the backup container** (env is baked at create time, and `make prod-deploy`
   does *not* touch `backup`):
   ```bash
   make prod-run CMD='docker compose -f docker-compose.prod.yml up -d --force-recreate backup'
   ```
6. Test: `make prod-backup-now` → expect `✓ r2: daily/<date>/…` and **no** `AccessDenied`.
   Confirm: `docker exec clinic_backup rclone lsl r2:clinic-backups/db/daily/ | tail`.

---

## Phase B — cutover window (hard downtime starts)

Pick a low-traffic hour. Announce downtime if anyone depends on the mini app / NocoDB.

1. **Stop the old host** (halts scheduler → tunnel → all writers):
   ```bash
   ssh old-host "cd clinic-backend && make prod-run CMD='docker compose -f docker-compose.prod.yml down'"
   ```
2. **Final capture on the old host** (DB is now quiescent; token is now safe to copy).
   SSH in and open one `sops exec-env` subshell so `$DB_USER` and Compose interpolation
   resolve with no plaintext file on disk:
   ```bash
   ssh old-host
   cd clinic-backend
   sops exec-env secrets.production.env bash     # secrets now in this shell's env
   # --- inside the subshell ---
   D=$(date +%Y%m%d-%H%M); mkdir -p /tmp/final/$D
   docker compose -f docker-compose.prod.yml up -d db && sleep 8
   docker exec clinic_db_prod pg_dump -U "$DB_USER" clinic | gzip > /tmp/final/$D/clinic.sql.gz
   docker exec clinic_db_prod pg_dump -U "$DB_USER" noco   | gzip > /tmp/final/$D/noco.sql.gz
   tar czf /tmp/final/$D/secrets.tgz    .secrets/
   tar czf /tmp/final/$D/minio-data.tgz minio-data/
   docker compose -f docker-compose.prod.yml down
   echo "final set at /tmp/final/$D"
   exit                                          # drop the secrets
   ```
3. **Transfer** old host → new host (direct is fastest; or hop through this PC):
   ```bash
   ssh old-host 'ls /tmp/final'          # note the timestamp dir
   scp -3 old-host:/tmp/final/<ts>/*.{gz,tgz} new-host:/tmp/final/
   ```
4. **Restore on the new host:**
   ```bash
   ssh new-host
   cd ~/clinic-backend
   tar xzf /tmp/final/*/minio-data.tgz          # → ./minio-data/
   tar xzf /tmp/final/*/secrets.tgz             # → ./.secrets/
   ```
   Then restore Postgres — see [Restore Postgres](#restore-postgres). No `secrets-decrypt`
   step: the restore and bring-up commands are wrapped in `sops exec-env` (below).
5. **Bring the full stack up** (cloudflared included — this is the handover):
   ```bash
   make prod-run CMD='docker compose -f docker-compose.prod.yml up -d'
   ```
   Same tunnel token → the DO connector registers with Cloudflare and public traffic
   flows to DO. **No Cloudflare dashboard change needed.**
6. **Enable auto-deploy** now that DO is the live host:
   ```bash
   sudo systemctl enable --now clinic-deploy.timer
   ```

---

## Phase C — validation

Run through [the checklist](#validation-checklist). Only when it's green do you touch GCP.

---

## Phase D — decommission (after ~1 week of DO running clean)

1. Remove the `gcp` recipient from `.sops.yaml`; `make secrets-encrypt`; `rm .env.production`; commit + push.
2. On GCP: `docker compose ... down -v` is **not** needed — just **stop the VM** (keep the
   disk) for the first week as warm rollback, then delete.
3. Delete `/tmp/final/*` on both hosts (contains PII + the Zalo secret).
4. Update `~/.ssh/config`: remove `old-host`, keep `new-host`.
5. Update `CLAUDE.md` server-access section: SSH alias, hostname, "moved GCP → DO".

---

## Rollback

The old host is untouched until Phase D, so rollback is trivial **any time before decommission**:

```bash
# stop the new host so the two connectors don't both serve
ssh new-host "cd clinic-backend && make prod-run CMD='docker compose -f docker-compose.prod.yml down'"
# bring the old host back
ssh old-host "cd clinic-backend && make prod-run CMD='docker compose -f docker-compose.prod.yml up -d'"
```

Cost of rollback = any bookings/data written to the new host during the window are lost
(re-migrate the fresh dump back if needed). The tunnel follows whichever host is up.

---

## Restore Postgres

The `clinic_api` role is **cluster-global** and is **not** contained in a single-DB
`pg_dump`. The `clinic` dump contains `GRANT ... TO clinic_api` lines, so the role must
exist **before** the restore or those grants error out.

Run under one `sops exec-env` subshell — `$DB_USER` / `$DB_API_PASSWORD` and Compose
interpolation resolve with no plaintext `.env.production` on disk.

```bash
sops exec-env secrets.production.env bash
COMPOSE="docker compose -f docker-compose.prod.yml"

# 1. Bring up Postgres only. On a fresh volume this creates empty
#    clinic (POSTGRES_DB) + noco + authentik (infra/db/init-prod-dbs.sql).
$COMPOSE up -d db
sleep 8

# 2. Create the clinic_api role FIRST (dump grants reference it).
#    Password equals DB_API_PASSWORD, already in this shell's env.
docker exec -i clinic_db_prod psql -U "$DB_USER" -d clinic \
  -c "CREATE USER clinic_api WITH PASSWORD '$DB_API_PASSWORD';"

# 3. Restore the dumps into the empty DBs.
gunzip -c /tmp/final/*/clinic.sql.gz | docker exec -i clinic_db_prod psql -U "$DB_USER" -d clinic
gunzip -c /tmp/final/*/noco.sql.gz   | docker exec -i clinic_db_prod psql -U "$DB_USER" -d noco

# 4. Sanity: row counts should match GCP.
docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c \
  "SELECT count(*) AS patients FROM patients; SELECT count(*) AS appts FROM miniapp_appointments;"

exit    # leave the secret-bearing subshell
```

Alternative: skip step 2 and run `cd backend && NODE_ENV=production DB_HOST=localhost npm run db:init`
after the restore — its idempotent `ensureReaderUser` recreates the role + grants. Prefer
the explicit `CREATE USER` above for a data restore so `db:init` never touches the schema.

---

## Validation checklist

- [ ] `docker compose ps` — all containers `Up` / `healthy` (scheduler may be `starting` for 5 min).
- [ ] Postgres row counts (`patients`, `prescriptions`, `miniapp_appointments`) match GCP's last numbers.
- [ ] `noco` restored — log in to `https://nocodb.<domain>`, tables render.
- [ ] MinIO images present — open a patient attachment URL (`https://s3.<domain>/clinic/...`).
- [ ] `.secrets/` in place — scheduler logs show a **successful Zalo token refresh on boot** (not a `-501`/burn error). This is the single most important check.
- [ ] Public API: `curl https://nocodb.<domain>/miniapp/health` → 200.
- [ ] Tunnel is serving from DO: Cloudflare Zero Trust → the tunnel shows the DO connector `Healthy`, GCP connector gone.
- [ ] `make prod-healthcheck-now` → board all-green, no alert email.
- [ ] Auto-deploy timer green: `systemctl status clinic-deploy.timer`; push a trivial commit and confirm it deploys.
- [ ] DO Cloud Firewall verified: from an outside network, `5432/8010/9000/9001` are **refused**; only Tailscale reaches them.
- [ ] First nightly backup (23:00 VN) lands in `backups/` and R2 under the new host.
