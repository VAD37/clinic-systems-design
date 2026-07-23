# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Read order

1. This file
2. `AGENTS.md` (canonical AI contract — note the stale items called out below)
3. `docs/operations/troubleshooting.md` — known prod gotchas + deliberate trust trade-offs ("is this a bug?" FAQ)
4. `docs/architecture/overview.md` — current-state architecture: containers, real cron jobs, watchdogs, data flow, invariants (the old `docs/dev/architecture.md` was retired and deleted)
5. `docs/services/<name>.md` for any service you're touching, then source

**Doc precedence:** on infra facts, `docs/operations/` (`deploy.md`) wins; on failure
behavior, `docs/operations/troubleshooting.md` wins; `docs/design/` is target-state,
never current-state. Full per-doc status index: `docs/README.md`.

When entering any service or package directory, read all `*.md` files there before reading source code.

## Data privacy — this repo is public

Never commit real patient, operator, or infrastructure-identifying data. Canonical anonymous placeholders and the public-vs-private rules live in `docs/dev/data-anonymization.md` — read it before adding fixtures, seed data, or ops docs.

## Server access & deploy model

- **Production runs on the remote production server**, accessed via your local SSH config alias `clinic-0` (e.g. `ssh clinic-0`). `docs/operations/deploy.md` is the authoritative stack reference.
- **Deploy is GitHub-pull, automatic:** a systemd timer unit on the server polls `origin/master` every 2 min → `git pull --ff-only` → `make prod-deploy`. Log: `~/clinic-backend/logs/auto-deploy.log`. The server has **read-only / pull permission only** — it cannot push back. Caveat: `make prod-deploy` rebuilds only `backend-{api,scheduler,zalo}` + `autoheal`; changes to the `backup` container or infra services (db/redis/nocodb/minio/traefik/cloudflared) need a manual rebuild via `make prod-run CMD='docker compose ... build && ... up -d --force-recreate'` on the host.
- **Secrets never hit disk.** There is no `make secrets-decrypt` and no plaintext `.env.production` on the host. `make prod-deploy` / `prod-setup` / `prod-up` wrap Docker Compose in `sops exec-env secrets.production.env '<cmd>'`, which decrypts in-memory and injects the values into the compose process env. Compose reads them via `${VAR}` interpolation and the null-valued `environment:` pass-through keys (the `x-backend-env` anchor in `docker-compose.prod.yml` — the file-free replacement for the old `env_file:`). For any ad-hoc host command needing secrets, use `make prod-run CMD='…'`.
- **All edits go through this repo.** Config changes, env/secret changes (via SOPS), Dockerfile changes, schema changes — commit them here and push. Never edit files directly on the server; the next pull would clobber them and the change wouldn't be reproducible.
- **Schedule changes (cron expressions, intervals) require a code change + commit + redeploy** — they are no longer DB-overridable. Notification on/off and work hours stay live-editable in NocoDB / `settings` + `clinic_config`.
- **Prod-state SSH reads** (querying live DB, inspecting containers) require explicit user approval each time — the harness gates them.

## Current state — overrides for stale items

- **Production is live** on the remote server (Cloudflare Tunnel → Traefik → containers). AGENTS.md still says "Phase 2 — all Zalo work uses `clinic_test` until validated"; that gating is no longer in effect. Production paths run against `clinic`. `clinic_test` exists only for integration tests.
- **Authentik / OIDC / forward-auth was removed** from `docker-compose.prod.yml`. Any residual OIDC vars in `.env.production` are residue — do not wire them up. (The OIDC/Authentik block has been dropped from `.env.example`.)
- **Production stack** (`docker-compose.prod.yml`): Postgres, Redis, NocoDB, MinIO, Traefik, Cloudflare Tunnel (cloudflared), backup (cron + rclone → R2), autoheal (restarts `backend-scheduler` on unhealthy), `backend-api`, `backend-scheduler`. `backend-zalo` is built but gated behind `profiles: [disabled]`.
- **Public routes**: `pk.${DOMAIN}` → NocoDB; `pk.${DOMAIN}/miniapp/*` → `backend-api` (Traefik strips `/miniapp`); `pks3.${DOMAIN}` → MinIO S3 API. `backend-scheduler` has no public route — internal `/health` and `/health/zalo-token` only.
- **Env files**: `shared/config.ts` loads `.env.dev` by default and `.env.production` when `NODE_ENV=production`, both from the repo root. There is no plain `.env`. Production secrets are **not committed** (this repo is public) — the SOPS-encrypted `secrets.production.env` is gitignored and delivered to the server out of band; `.sops.yaml` keeps the age recipients for local re-encryption. The trailing `.env` lets SOPS auto-detect dotenv format so VS Code SOPS extensions can edit it directly.

## Commands

The Makefile is **infra-only** (Docker compose orchestration). All app commands run from `backend/` via npm. Do not add make targets for app-level work — extend `backend/package.json` instead.

### Make targets that exist

```
make secrets-encrypt       # .env.production -> secrets.production.env (commit the encrypted file, then rm .env.production)
make secrets-edit          # in-place edit of secrets.production.env via $EDITOR (no plaintext file)
make prod-run CMD='…'      # run any command with secrets injected in-memory via sops exec-env
make prod-setup            # one-shot prod bring-up on a fresh host (sops exec-env wrapped)
make prod-up / prod-down   # start / stop the full stack (sops exec-env wrapped)
make prod-deploy           # rebuild + restart backend-zalo, backend-scheduler, backend-api, autoheal
make prod-deploy-api       # rebuild + restart backend-api only
make prod-cache-bust       # DEL clinic:config:v1 in Redis (⚠ code caches v2 — see docs/dev/must-fix.md M15)
make prod-backup-now       # run the Postgres backup immediately
make prod-healthcheck-now  # run the daily health report now (--force-email to smoke-test SMTP)

# LAN-only dev/debug stack (docker-compose.dev.yml) — see docs/operations/dev-stack.md
make dev-up                # bring up the local dev/debug stack
make dev-down              # stop the dev stack
make dev-nuke              # tear down dev stack + volumes
make dev-logs              # tail dev stack logs
make dev-rebuild           # rebuild dev images
make dev-db-init           # init schema on the clinic_dev DB
make dev-crawl-bootstrap   # bootstrap crawl into the dev stack
make dev-noco-bootstrap    # bootstrap NocoDB in the dev stack
make dev-healthcheck-now   # run the health report against the dev stack
```

A LAN-only dev/debug compose stack (`docker-compose.dev.yml`, driven by the `dev-*` make targets above) exists for integration and debugging — see `docs/operations/dev-stack.md`. The lightweight local loop is still `cd backend && npm run dev` (tsx watch on `src/index.ts`) against an externally-provided Postgres/NocoDB/MinIO/Redis. Both are valid: reach for the dev stack when you need the full containerized environment, and `npm run dev` for a fast edit loop.

Older docs and muscle memory reference make targets that are **not** in the current Makefile (`make setup`, `make dev`, `make logs`, `make down`, `make db-init`, `make noco-bootstrap`, `make scout`, `make crawl-*`, `make clean`, `make dev-api`, `make prod-blueprint/migrate/up/down/logs/db-init/db-create/restart-auth/noco-bootstrap`). They don't exist — run the underlying `docker compose` or `cd backend && npm run …` instead. (The `dev-*` targets above are the real ones.)

### Backend npm scripts (`cd backend && …`)

- Entrypoints: `npm run dev` (tsx watch on `src/index.ts`, the legacy combined dev server), `npm run build`, `npm run start:api`, `npm run start:scheduler`, `npm run start:zalo`.
- DB: `npm run db:init`, `npm run db:sync-config`, `npm run noco:bootstrap`, `npm run noco:sync`, `npm run migrate:workflow`.
- Crawler/migrations: `npm run crawler -- --action=<scout|debug|scrape-patient-details|scrape-presc-details|migrate-patients|migrate-prescriptions|refresh-patients|full-refresh|...>`, plus shortcuts `migrate:patients`, `migrate:prescriptions`, `migrate:medicines`, `refresh:patients`, `refresh:prescriptions`, `refresh:full`, `scheduler:once`.
- Zalo helpers: `npm run zalo:auth`, `npm run zalo:lookup`, `npm run zbs:template`.
- Reports: `npm run report:patient`, `npm run report:db`.

### Tests (vitest, named projects in `backend/vitest.config.ts`)

```
cd backend
npm test                  # unit only (default)
npm run test:integration
npm run test:workflows
npm run test:crawler      # long timeout; needs browser
npm run test:zalo
npm run test:all          # unit + integration + workflows + crawler
npm run test:watch        # unit, watch mode
```

`integration`, `workflows`, and `crawler` projects use a global setup (`tests/setup/setup-db.ts`) that requires Postgres reachable. They run sequentially in a single fork (shared DB).

Single file: `cd backend && npx vitest run --project=unit path/to/file.test.ts`.

### Type-check (run before commit)

`cd backend && npx tsc --noEmit`

## Architecture map

Three production containers share one codebase, different entrypoints:

| Container | Entrypoint | Role |
|---|---|---|
| `backend-api` | `src/index-api.ts` | Public miniapp API: clinic data, appointments. Redis 5-min cache → Postgres fallback. Two pg pools (read=5, write=3). Zalo Bearer-token auth via `appsecret_proof`. Rate-limited writes. DB user `clinic_api`. |
| `backend-scheduler` | `src/index-scheduler.ts` | All cron jobs + Playwright crawler + Zalo token refresh on boot. Sole writer for Zalo refresh_token (`ZALO_CAN_REFRESH_TOKENS=true`) — single-use on Zalo's side, must not be set elsewhere. |
| `backend-zalo` | `src/index-zalo.ts` | Zalo OA inbound webhook. Currently disabled in compose. |

`src/index.ts` is the legacy combined dev entrypoint — webhook + scheduler in one process for `npm run dev`.

### Service boundary rules (convention, not compiler-enforced)

- `services/vietmis-crawler/` — pure Playwright; no DB, no MinIO, no `db-sync` imports.
- `services/crawler/` — the only bridge: owns Page + BrowserContext, wires scraper → db-sync.
- `services/db-sync/` — pure DB writes; no Playwright imports.
- `shared/zalo/` — Zalo OA HTTP client; no `services/` imports.
- `services/zalo/` — inbound webhook + token verification used by `index-api.ts`.
- `services/scheduler/` — cron triggers; delegates to workflows + crawler.
- `services/workflows/` — patient state machine; no `scheduler/` or `services/zalo/` imports.
- `index-api.ts` — never imports from `services/scheduler/` or `services/workflows/`.

### Single sources of truth

- Env vars → `backend/src/shared/config.ts` (never read `process.env` elsewhere).
- Shared types → `backend/src/shared/schema.ts` (`Crawler*` for scraped data, DB types mirror SQL with `Insert` variants).
- Logging → `backend/src/shared/logger.ts` (writes console + `backend/logs/app.log`).
- Async job wrapper → `backend/src/shared/runner.ts` (`runService("name", fn)`).
- DB schema DDL → `backend/src/db/schema.sql`; apply via `npm run db:init`.

### Cron jobs (schedule baked into `scheduler.ts` — redeploy to change)

| Job | Cadence |
|---|---|
| `cron-daily-maintenance` | daily 02:00 VN |
| `cron-medicines-sync` | daily 04:00 VN |
| `cron-incremental-prescription-refresh` | every 5 min |
| `cron-reminder-check` | every 5 min |
| `cron-post-exam-check` | every 5 min |
| `cron-zalo-token-refresh` | every 4 hours |
| `cron-reconciler` | every 30 min |
| `cron-tags-rebuild` | daily 03:00 VN |

Two high-frequency interval workers also run (not cron-scheduled): `cron-outbox-worker` (~15s, drains `outbox_messages`) and `cron-outbox-reaper` (~1 min, resets stale claims).

There are no per-job DB toggles. The crawler jobs always run. Outbound Zalo messages are gated by a **single** settings row, `notifications_enabled` — checked inside each workflow handler (`handle-prescription-delivery`, `handle-return-reminder`, `handle-post-checkup`). Off → events marked `skipped`, no message sent.

### Databases

- `clinic` — main DB.
- `clinic_test` — integration test DB. Schema initialized by running `npm run db:init` against it (set `DB_NAME=clinic_test` in env). Test scripts use `cross-env DB_NAME=clinic_test`. Test seed data uses `BN99…` / `DT99…` codes — never collides with vietmis data.
- `noco` — NocoDB metadata. Created by `infra/db/init-prod-dbs.sql` on first prod boot, or by `infra/db/init-noco-db.sh` in dev.

## TypeScript rules

`tsconfig.json` has `strict: true`. Additionally:

- No `any` without a comment explaining why the type is unknowable.
- No `as X` on external data (DOM, API responses, Zalo events, `page.evaluate` results, DB JSONB) — parse explicitly, return `null` on failure. Prefer `unknown`.
- Explicit return types on all exported functions.
- `Partial<T>` typed against `shared/schema.ts` for `*.expected.ts` crawler test fixtures (compile error catches renames).

## Validation before commit

1. `cd backend && npx tsc --noEmit`
2. `cd backend && npm test`
3. If you touched crawler / DB / workflow code, run the matching `test:*` project.

## Repo layout

- `backend/` — TypeScript service (the product).
- `miniapp/` — Vite frontend for the Zalo mini app (separate `package.json`, separate install).
- `docs/README.md` — index of every doc with status badge (CURRENT / TARGET-DESIGN / HISTORICAL / STALE / ARCHIVE).
- `docs/services/` — service contracts (role, API, file map, testing).
- `docs/operations/` — operator-facing current truth: `deploy.md` (prod stack, backups, deploy model, schema changes, rollback), `verification.md` ("is prod OK?" checklist), `runbook.md` (alert→action + dependency-down), `backup-restore.md`, `conventions.md`, `config-surface.md`, `data-retention.md`, `troubleshooting.md`.
- `docs/architecture/` — current-state architecture (`overview.md`: containers, cron jobs, watchdogs, data flow, invariants).
- `docs/design/` — target-state system design (10 files). Never read as current state.
- `docs/dev/` — standards, audit register, must-fix register, historical runbooks.
- `docs/clinic/`, `docs/research/` — operational and crawler reference content.
- `infra/` — db init SQL, backup container (cron + rclone → Cloudflare R2), docker-proxy.
- `.env.dev`, `.env.production` — gitignored. Single template for both: `.env.example` (section-split: COMMON / DEV OVERRIDES / PROD ONLY / OPTIONAL).
