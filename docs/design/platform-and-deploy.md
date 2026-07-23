---
name: design-platform-and-deploy
description: System 8 — the single-node platform: Docker Compose topology, Traefik + Cloudflare Tunnel routing, SOPS secrets, backups to R2, and the GitHub-pull deploy model.
---

# System 8 — Platform & Deploy

> Status: TARGET-DESIGN (design of record, not current state)

**Read after [`readme.md`](readme.md).**

## Role

System 8 is the ground the other seven stand on: one small VM running one Docker Compose
stack, reached from the internet through a Cloudflare Tunnel, deployed by pulling this repo.
It owns no domain logic. Its job is to make the rest **reproducible, reachable, and
recoverable** — every byte of config in Git, every secret encrypted in Git, every night's
data copied off-box — while staying deliberately small (readme §1 goal 5, §2 principle 7).
This doc is the target reference; [`../operations/deploy.md`](../operations/deploy.md)
and [`../operations/troubleshooting.md`](../operations/troubleshooting.md) are the operational companions
(step-by-step bring-up, prod gotchas).

## Topology (the container/service map)

**Host:** a single small host — since 2026-07-21 the home server (a Raspberry Pi 5, aarch64,
Vietnam egress), reached via the SSH alias `clinic-0`; the former GCP VM was stopped/retired
at cutover (see [`../dev/migration-do.md`](../dev/migration-do.md) — host identity per
[`../operations/deploy.md`](../operations/deploy.md), which wins on infra facts). The
design is host-agnostic: one Debian node, one Compose file: `docker-compose.prod.yml`.

| Container | Image / build target | Role | Public? |
|---|---|---|---|
| `clinic_db_prod` | `postgres:16.3-alpine` | Truth store — `clinic`, `clinic_test`, `noco` DBs | no (Tailscale `:5432`) |
| `clinic_redis` | `redis:7-alpine` | 5-min read cache for `backend-api` | no |
| `clinic_nocodb_prod` | `nocodb/nocodb` | Nurse data grid | **yes** `nocodb.${DOMAIN}` |
| `clinic_minio_prod` | `minio/minio` | Blob store (patient images) | **yes** `s3.${DOMAIN}` |
| `clinic_traefik` | `traefik:v3.6` | Reverse proxy, routes by Host + path | internal edge |
| `clinic_cloudflared` | `cloudflare/cloudflared` | Tunnel agent (dials out) | edge |
| `clinic_backend_api` | build `production-api` | System 5 + Observability cron | **yes** `nocodb.../miniapp` |
| `clinic_backend_scheduler` | build `production-scheduler` | Systems 1/3/4 + Zalo token refresh | no (health only) |
| `clinic_backend_zalo` | build `production-zalo` | System 6 — gated `profiles: [disabled]` | (off) |
| `clinic_backup` | build `infra/backup` | Nightly `pg_dump` → local + R2 | no |
| `clinic_autoheal` | `willfarrell/autoheal:1.2.0` | Restarts unhealthy containers | no |

All share one bridge network (`prodnet`). Named volumes: `postgres_data`, `nocodb_data`,
`cache_data` (Vietmis session + Zalo cache). Host bind-mounts: `./minio-data` (blobs),
`./backups` (dumps), `./.secrets` (Zalo token files — `rw` for the scheduler, `ro` for api).
The three `backend-*` containers are **`dist`-only**: the production Dockerfile targets copy
compiled JS + prod `node_modules` — no `src/`, no `tsx`, no devDeps. In prod you run
`node /app/dist/index-scheduler.js`, never `npm run`/`tsx`.

## Networking & routing (Cloudflare Tunnel → Traefik → containers; public routes)

TLS terminates at Cloudflare's edge; `cloudflared` dials **out** to Cloudflare, so the host
firewall needs **no inbound ports**. Everything past the tunnel is plain HTTP on `prodnet`.
Traefik routes by Host header + path prefix using Docker labels:

| Public URL | → Container | Notes |
|---|---|---|
| `nocodb.${DOMAIN}` | `nocodb` | router priority 1 (catch-all for the host) |
| `nocodb.${DOMAIN}/miniapp/*` | `backend-api` | priority 100; `strip-miniapp` middleware removes `/miniapp` so the app sees `/api/v1/...` |
| `s3.${DOMAIN}` | `minio` (S3 API :9000) | S3 clients + NocoDB attachments |

`backend-scheduler` has **no public route** — it exposes `/health`, `/health/liveness`, and
`/health/zalo-token` on the internal port only, reachable at `http://backend-scheduler:3001`
inside `prodnet`. The Traefik dashboard is not routed publicly; reach it via SSH port-forward
(`ssh -L 8080:localhost:8080 <prod-host>`). Internal service-to-service traffic (api→Redis,
scheduler→MinIO, everyone→Postgres) uses container DNS names and never touches Traefik.

## Secrets (SOPS + age)

Production secrets live in Git, **encrypted**, as `secrets.production.env` (SOPS + age;
recipients declared in `.sops.yaml`). Nothing sensitive is ever committed in plaintext, and
nothing sensitive lives only on the server. Workflow:

- `make secrets-edit` — in-place decrypt → `$EDITOR` → re-encrypt.
- `make secrets-encrypt` — `.env.production` → `secrets.production.env` (commit the encrypted
  file, then `rm .env.production`).

**The plaintext secrets file never lands on the server's disk.** There is no
`make secrets-decrypt`. Every command that needs secrets is wrapped in
`sops exec-env secrets.production.env '<cmd>'` (`make prod-deploy`, `prod-setup`, `prod-up`,
and `make prod-run CMD='…'` for ad-hoc use), which decrypts in-memory and injects the values
into the child process environment for that command only.

The trailing `.env` on the filename lets SOPS auto-detect dotenv format, so VS Code SOPS
extensions edit it directly. At runtime `shared/config.ts` no longer finds a
`.env.production` file inside the containers — Compose injects every backend var through the
`x-backend-env` pass-through anchor (null-valued `environment:` keys forwarded from the
SOPS-injected process env), which replaced the old `env_file: .env.production`. Adding a
recipient (e.g. a new operator's age key) is a `.sops.yaml` edit + re-encrypt — a normal
commit, not a server-side action.

## Deploy model (GitHub-pull; read-only server)

Deploy is **GitHub-pull**, not push. The server watches this repo's default branch, pulls new
commits, and redeploys itself. Its credential is **read-only / pull-only** — it cannot push
back. This is the single most important operational invariant:

- **Every change goes through the repo** — config, `docker-compose.prod.yml`, Dockerfiles,
  schema DDL, and secrets (via SOPS). Commit and push; the server converges on the next pull.
- **Never edit files directly on the server.** The next pull clobbers hand-edits, and the
  change is unreproducible. If it isn't in Git, it doesn't exist.
- **Schedule/cron changes are code-only.** Cron expressions live in `scheduler.ts`; changing a
  cadence is a commit + redeploy, not a DB toggle. (Only `notifications_enabled` and work-hours
  stay live-editable in NocoDB — see readme/Workflow.)
- **The Makefile is infra-only** (Compose orchestration: `prod-deploy`, `secrets-*`,
  `prod-cache-bust`). App-level commands run from `backend/` via npm. Don't add app targets to
  the Makefile.

Redeploy rebuilds the affected `backend-*` images and restarts them (`make prod-deploy`, or
`prod-deploy-api` for the API alone). Because images are `dist`-only, the build compiles TS →
`dist` inside the image; the running container never sees source.

## Backups & disaster recovery

The `backup` container runs `crond` and fires `pg_dump` **nightly at 23:00 Vietnam time**,
writing to the host bind-mount `./backups/postgres/daily/YYYYMMDD/{clinic,noco}.sql.gz` — the
real files on the host disk, **not** the similarly-named Docker volume. Typical sizes:
`clinic.sql.gz` ≈ 2.5 MB, `noco.sql.gz` ≈ 80 KB (readme §1: the data is not intensive). Local
rotation keeps 7 daily + monthly snapshots; `rclone` then uploads to **Cloudflare R2**
(`daily/YYYYMMDD/`, weekly on Sundays), where R2 lifecycle rules enforce retention (daily 30d,
weekly 84d) — the script never deletes from R2.

`./minio-data` is deliberately **not** backed up: patient images are re-scrapable from
vietmis. Zalo token files (`./.secrets`) are the one small stateful bit outside Postgres worth
capturing manually before a host rebuild. **Recovery** is: provision a VM, install Docker,
clone the repo, restore the latest `*.sql.gz` into Postgres and bring the stack up — all under
one `sops exec-env secrets.production.env bash` subshell (no plaintext file) — then let the
crawler backfill MinIO. Because the whole stack is a Compose file in
Git plus one nightly dump, DR is a clone + a restore, not an archaeology project.

## Reliability additions this design introduces (readiness gates, autoheal, log shipping)

The platform already provides a **liveness** backstop: `backend-scheduler` has a Docker
`healthcheck` that returns 503 when the crawler is wedged (incremental refresh stale) or during
the nightly hygiene-restart window, and `clinic_autoheal` (commit `4a0768e`) restarts any
container that flips unhealthy. Keep autoheal as the backstop for a wedged process the
in-process timeout cannot clear. This design adds the platform-level capabilities the
observability system (System 7) depends on:

- **Liveness stays the ONLY Docker healthcheck.** The Docker `healthcheck` remains wired to
  the existing `/health/liveness` and nothing else. Autoheal restarts whatever that probe marks
  unhealthy — which is exactly why **readiness must never feed it**: a readiness-as-healthcheck
  gate that stays red until the first successful crawl would have autoheal kill
  `backend-scheduler` *mid-first-crawl*, every time (restart → not-ready-yet → restart, a
  self-inflicted crash loop). Liveness and readiness are different questions with different
  consumers, and only liveness may drive restarts.
- **Readiness endpoint (CRAWL-4) — for scripts and humans, never autoheal.** `backend-scheduler`
  gains an internal `/health/ready` that turns 200 only once the first successful crawler run
  since boot has completed (first `ok = true` `scheduler_run_log` row). Consumers: deploy
  verification scripts ("did the new image actually complete a run?"), operators over SSH, and
  the System 7 health report — **never** the Docker `healthcheck`. A boot crash-loop that never
  completes a run stops being invisible, without becoming a restart loop.
- **Log shipping (OBS-3) — committed, minimal.** Docker `json-file` logging with rotation
  (`max-size`/`max-file`) on every container, plus an `rclone` sync of the rotated files to R2
  riding the existing `backup` container pattern. No dedicated log store, no log broker — at
  single-clinic volume, grep over synced JSON files is the query engine.
- **Metrics — SQL views, not a metrics stack.** No metrics library, no scrape endpoint, no
  extra port. The append-only tables (`scheduler_run_log`, `patient_workflow_events`,
  `zalo_messages`, `outbox_messages`) already hold the numbers; System 7 defines SQL views over
  them and folds the results into the existing health report + daily digest (see
  [`observability.md`](observability.md)). One less dependency, one less unwatched port, same
  answers.

None of these change the topology's shape: they are logging options, one internal endpoint,
and SQL views on the existing single node.

## The single-instance constraint (why, and what to guard before scaling out)

**Correctness assumes exactly one `backend-scheduler` instance.** The crawler lock is
in-memory (`services/scheduler/lock.ts`), and the outbox worker (System 4) will claim work
from a single process. Today the event claim is an unconditional `UPDATE` (not a CAS on
`pending`), the outbox `SELECT` has no `FOR UPDATE SKIP LOCKED`, and the Zalo tracking id is
timestamp-derived so Zalo won't dedup (DEL-7). A second scheduler replica would therefore
**double-send messages and overlap crawls**.

This is a **hard constraint, documented and guarded** (readme §2 principle 7): do not silently
run two. Scaling the scheduler to 2 replicas requires the atomic-claim work in Systems 3/4
**first** — atomic CAS claim (`UPDATE…WHERE status='pending'…RETURNING`), `FOR UPDATE SKIP
LOCKED` on the outbox, and a stable `dedup_key` idempotency hint (readme §5.4). Until that
lands, replica count for `backend-scheduler` stays at 1, full stop. `backend-api` is
stateless behind Traefik and *could* scale horizontally, but at single-clinic volume there is
no reason to.

## Stack

Docker Compose (single-node orchestration) · Traefik v3 (Host + path routing via Docker
labels) · cloudflared (Cloudflare Tunnel, outbound-only, TLS at edge) · rclone → Cloudflare R2
(off-box backups + log shipping) · SOPS + age (encrypted-in-Git secrets) · GitHub (pull-based
deploy, read-only server) · Node/TS app containers built `dist`-only. No CI/CD pipeline, no
Kubernetes, no orchestrator beyond Compose — the single VM is the intended target, not a
stepping stone (readme §1 goal 5, non-goals).

## Current vs Target

| Today | Target (this design) |
|---|---|
| Liveness probe + autoheal on `backend-scheduler` (exists) | Keep as the wedge backstop — and keep it the *only* Docker healthcheck |
| No readiness gate; boot crash-loop invisible (CRAWL-4) | Internal `/health/ready` after first successful run — read by scripts/report, never by autoheal |
| Unstructured logs to a container file, gone on redeploy (OBS-3) | `json-file` logging + rotation; `rclone` syncs rotated logs to R2 |
| No metrics (OBS-4) | SQL views over the event tables, folded into the health report + daily digest |
| Single-instance assumption load-bearing but implicit (DEL-7) | Documented hard constraint; atomic-claim work (Systems 3/4) gates any 2nd replica |
| Nightly `pg_dump` → local + R2 (exists) | Unchanged — correct and cheap |
| SOPS-encrypted secrets in Git; GitHub-pull deploy (exists) | Unchanged — the reproducibility guarantee |

**Cross-refs:** [`readme.md`](readme.md) (spine + §5 canonical contracts) ·
[`observability.md`](observability.md) (System 7 — consumes log shipping, readiness, and the
metrics port this system provides) · [`data-and-contracts.md`](data-and-contracts.md) (the
Postgres/MinIO/Redis stores this platform hosts) · [`../dev/audit.md`](../dev/audit.md)
(defects addressed: OBS-3, OBS-4, CRAWL-4, DEL-7). Operational companions:
[`../operations/deploy.md`](../operations/deploy.md),
[`../operations/troubleshooting.md`](../operations/troubleshooting.md).
