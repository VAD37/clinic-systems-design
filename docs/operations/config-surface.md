---
name: config-surface
description: Every knob in the system, in three tables — env vars (config.ts), NocoDB live-editable rows, and code constants that require a redeploy to change.
---

# Config Surface

> Status: CURRENT — verified 2026-07-21 against `backend/src/shared/config.ts` (the single
> place `process.env` is read), `docker-compose.prod.yml`, `db/schema.sql` +
> `config/seed-data.json`, and the constants' source files.

Three kinds of knob, three change procedures:

| Kind | How to change | Takes effect |
|---|---|---|
| Env var | edit `.env.production` → `make secrets-encrypt` → `rm .env.production` → commit + push → auto-deploy recreates backend containers | next container start |
| NocoDB row | edit in NocoDB UI (`settings` / `clinic_config` tables) | live (≤ 5 min for cached clinic config) |
| Code constant | code change → commit → push → auto-deploy | next deploy |

---

## 1. Env vars (from `shared/config.ts`)

Only `config.ts` reads `process.env`. "Consumer" = which prod container actually uses
the value. All backend containers receive the app vars via the `x-backend-env` pass-through
anchor in `docker-compose.prod.yml` — the values are injected into the compose process by
`sops exec-env` at deploy time (no plaintext `.env.production` on disk; there is no
`env_file:` any more). Compose overrides some per-container — noted.

| Var | Default | Consumed by | Notes |
|---|---|---|---|
| `NODE_ENV` | `development` | all backend | compose sets `production`; selects `.env.production` loading |
| `PORT` | `3000` | all backend | compose maps `PORT_API` (3002), `PORT_SCHEDULER` (3001), `PORT_ZALO` (3000) into it per container |
| `DB_HOST` | `localhost` | all backend | compose sets `db` |
| `DB_PORT` | `5432` | all backend | |
| `DB_NAME` | `clinic` | all backend | tests use `clinic_test` |
| `DB_USER` | `clinic_user` | scheduler, zalo, db, backup | compose overrides to `clinic_api` for **backend-api** |
| `DB_PASSWORD` | *(required, lazy)* | scheduler, zalo, db, backup | compose sets api's to `DB_API_PASSWORD` |
| `DB_API_PASSWORD` | `""` (skip role creation) | api (as its `DB_PASSWORD`), `db:init` | password of the `clinic_api` role |
| `NOCODB_URL` | `http://localhost:8010` | `noco:*` scripts | |
| `ADMIN_USER` / `ADMIN_PASSWORD` | *(required, lazy)* | NocoDB, MinIO, noco scripts | shared admin credentials |
| `REDIS_URL` | `redis://localhost:6379` | api, healthcheck probe | compose sets `redis://redis:6379` |
| `VIETMIS_BASE_URL` | `https://clinic.vietmis.vn` | scheduler (crawler) | |
| `VIETMIS_USER` / `VIETMIS_PASS` | *(required, lazy)* | scheduler (crawler) | only throws when a crawl runs |
| `VIETMIS_SESSION_FILE` | `.vietmis-session.json` | scheduler | compose: `/data/cache/.vietmis-session.json` |
| `CRAWLER_HEADLESS` | headless unless `false` **and** `DISPLAY` set | scheduler | headed-without-X is force-overridden to headless (the 29-day-outage guard, `shared/headless.ts`) |
| `MINIO_ENDPOINT` | `http://localhost:9000` | scheduler | compose: `http://minio:9000` |
| `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` | `minioadmin` | scheduler, MinIO, NocoDB S3 | |
| `MINIO_BUCKET` | `clinic` | scheduler | |
| `MINIO_PUBLIC_BASE` | `http://localhost:9000/clinic` | scheduler (stored URLs) | prod: `https://s3.<domain>/clinic` |
| `CACHE_DIR` | `.cache` | scheduler | Docker volume `cache_data` |
| `ZALO_APP_ID` / `ZALO_SECRET_KEY` / `ZALO_OA_ID` | *(required, lazy)* | api, scheduler, zalo | |
| `ZALO_API_BASE` | `https://openapi.zalo.me` | shared/zalo | |
| `ZALO_ZBS_API_BASE` | `https://business.openapi.zalo.me` | shared/zalo | |
| `ZALO_SECRETS_DIR` | `<repo>/.secrets` | api (ro), scheduler (rw), zalo (ro) | compose: `/data/secrets` |
| `ZALO_CAN_REFRESH_TOKENS` | `false` | **scheduler only** = `true` | single-writer invariant — never set elsewhere (refresh_token is single-use) |
| `NC_SMTP_HOST` / `NC_SMTP_PORT` / `NC_SMTP_USERNAME` / `NC_SMTP_PASSWORD` / `NC_SMTP_FROM` | `""` / `465` / … | NocoDB (invites), api (healthcheck email) | one Gmail account serves both |
| `HEALTHCHECK_ENABLED` | **`false`** | api | gates the every-15-min report/alert cron (must-fix G1 — flipping the default is roadmap Phase C, a code/compose PR) |
| `HEALTHCHECK_ALERT_EMAIL` | `""` | api | alert recipient |
| `HEALTHCHECK_NOTIFY_SILENCE_DAYS` | `2` (garbage-guarded) | api | notify-silence window; raise if quiet weekends page you |
| `HEALTHCHECK_PRESCRIPTION_SILENCE_HOURS` | `72` (garbage-guarded) | api | silent-empty-crawl window: hours with no new prescription row before `prescription-inflow` pages; raise during multi-day closures (Tet) |
| `HEALTHCHECK_PING_URL` | `""` (disabled) | api | Healthchecks.io dead-man's-switch |
| `HEALTHCHECK_SCHEDULER_URL` / `HEALTHCHECK_MINIO_URL` / `HEALTHCHECK_NOCODB_URL` | compose-DNS defaults | api | probe targets |
| `HEALTHCHECK_CRON` | `*/15 * * * *` | api | schedule for the health report/alert cron |
| `HEALTHCHECK_ALERT_REPEAT_HOURS` | `6` | api | min hours before the same `down` alert re-emails (dedup via `alert_state`) |
| `HEALTHCHECK_OUTBOX_DEADLETTER_DOWN` | `1` | api | dead-letter count that trips the `outbox-deadletter` dimension `down` |
| `OUTBOX_*` group | worker `15000` ms · batch `20` · claim TTL `10` min · reaper `60000` ms · max attempts `5` · backoff base `60000` / cap `3600000` ms | scheduler | outbox worker/reaper tuning (`OUTBOX_WORKER_INTERVAL_MS`, `OUTBOX_BATCH_SIZE`, `OUTBOX_CLAIM_TTL_MINUTES`, `OUTBOX_REAPER_INTERVAL_MS`, `OUTBOX_MAX_ATTEMPTS`, `OUTBOX_BACKOFF_BASE_MS`, `OUTBOX_BACKOFF_CAP_MS`) |
| `RECONCILER_*` group | batch `200` · safety lap `1800000` ms (30 min) · failed-lookback `7` d | scheduler | reconciler tuning (`RECONCILER_BATCH_LIMIT`, `RECONCILER_SAFETY_LAP_MS`, `RECONCILER_FAILED_LOOKBACK_DAYS`) |
| `MONITOR_DIGEST_ENABLED` | `false` | api | gates the daily business-digest email cron |
| `MONITOR_DIGEST_CRON` | `0 0 * * *` (07:00 VN) | api | business-digest schedule |
| `LOG_MAX_BYTES` | `10485760` (10 MB) | all backend | log-file rotation size threshold |
| `LOG_KEEP_FILES` | `5` | all backend | rotated log files retained |
| `ZALO_SEND_MAX_ATTEMPTS` | `5` | shared/zalo | max attempts per outbound Zalo send |
| `ZALO_SEND_TIMEOUT_MS` | `20000` | shared/zalo | per-send HTTP timeout (ms) |

**Compose/infra-only vars** (never read by `config.ts` — consumed by
`docker-compose.prod.yml` templating, infra containers, or `backup.sh`):
`DOMAIN`, `CF_TUNNEL_TOKEN`, `LAN_BIND_ADDR` (default `127.0.0.1` — never `0.0.0.0` on
a public host), `TRAEFIK_DASHBOARD_AUTH`, `NC_AUTH_JWT_SECRET`, `NC_S3_*`,
`PORT_API` / `PORT_SCHEDULER` / `PORT_ZALO`, and the backup set `R2_BACKUP_BUCKET`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `CF_ACCOUNT_ID`, `DAILY_KEEP` (7),
`MONTHLY_KEEP` (90). Backup-var changes need a manual backup-container recreate
(env is baked at create time; `make prod-deploy` skips it).

Adding a new var: procedure in [deploy.md](deploy.md) § "Adding a new env var".

## 2. NocoDB live-editable rows (no redeploy)

| Table | Key | Meaning | Read by |
|---|---|---|---|
| `settings` | `notifications_enabled` (boolean `enabled`) | **Master switch for every outbound patient Zalo message.** Off → workflow events marked `skipped`, nothing sent. Seeded `false` on fresh install | each workflow handler, per send (`shared/db/notifications.ts`) — takes effect immediately |
| `clinic_config` | `working_hours` (JSON `WorkingHours`) | weekly schedule shown by the miniapp | `GET /api/v1/clinic*` — cached ≤ 5 min |
| `clinic_config` | `clinic_hours_override` (JSON array) | date-range closures / modified hours (Tet etc.) | same |
| `clinic_config` | `clinic_name` / `clinic_address` / `clinic_phone` | public clinic identity | same |

These are the **only** live-editable knobs. There are no per-job toggles — that
mechanism was removed; any doc mentioning `clinic_config` cron toggles is stale.
`clinic_config.schema_version` is informational (written by `db:init`) — don't edit.

Cache note: clinic-config values are served through Redis key `clinic:config:v2`
(TTL 300 s), so UI edits appear within 5 min. **`make prod-cache-bust` is currently a
no-op** — it deletes `clinic:config:v1` while the code caches `v2` (audit DATA-10,
must-fix M15; the Makefile fix is deferred to a code PR — this repo phase is docs-only).
To force an immediate re-read: `docker exec clinic_redis redis-cli DEL clinic:config:v2`.

## 3. Code constants (redeploy to change)

| Constant | Value | Where |
|---|---|---|
| Cron schedules (all 10 jobs) | see [conventions.md](conventions.md) table | `scheduler.ts:85-92` |
| Health report / alert cron | `*/15 * * * *` (every 15 min) | `index-api.ts:685` |
| Business digest cron | `0 0 * * *` UTC (07:00 VN) | `index-api.ts:701` |
| Crawler wall-clock timeouts | incremental 10 min · medicines 30 min · daily 5 h · browser-close 30 s | `scheduler.ts:60-64` |
| Startup-recovery stale thresholds | incremental 30 min · daily 25 h · token refresh 5 h | `scheduler.ts:117-122` |
| Liveness wedge window | 45 min | `index-scheduler.ts:53` (`REFRESH_STALE_MS`) |
| Hygiene-restart hour / min-uptime | 00:00 VN / 12 h | `index-scheduler.ts:54-55` |
| `/health/zalo-token` alert threshold | 2 h | `index-scheduler.ts:31` |
| Health thresholds (`DEFAULT_THRESHOLDS`) | crawler stale 45 min · zalo min-volume 3 · fail-rate 50 % · token-refresh stale 9 h · notify silence 2 d (env-tunable) · token down 3 h / warn 6 h · max uptime 26 h | `report.ts:96-111` |
| Clinic-config cache | key `clinic:config:v2`, TTL 300 s | `index-api.ts:172-173` |
| Rate limits | appointments 5/15 min/IP · profile 60/15 min/IP · per-UID 5 bookings/day | `index-api.ts:164-180,341` |
| Workflow timing | stale-prescription skip 24 h · no-exam-date fallback +7 d · reminder = exam−1 d · post-checkup = exam+3 d · drain limit 1000 | `handle-prescription-delivery.ts:43,48`, `handle-return-reminder.ts:128`, `run-workflow.ts:39` |
| Incremental-refresh scan caps | 100 pages · 50 patients per tick (deep-backlog budget) | `incremental-prescription-refresh.ts:58-60` |
| ZBS template IDs | examConfirm 611469 · postCheckup 611468 · scheduleConfirm 611467 · appointmentReminder unregistered | `shared/zalo/templates.ts` |
| Autoheal cadence | poll 30 s · start-period 300 s | `docker-compose.prod.yml` (autoheal env) |
| Scheduler container mem/heap | `mem_limit 1280m` · V8 heap 384 m | `docker-compose.prod.yml` (backend-scheduler) |
| Backup schedule | 23:00 VN (container-local TZ) | `infra/backup/Dockerfile` crontab |

Change procedure for anything in table 3: edit the constant, `npx tsc --noEmit`,
`npm test`, commit, push — auto-deploy does the rest ([deploy.md](deploy.md)). Backup
Dockerfile/crontab changes additionally need the manual backup-container rebuild.
