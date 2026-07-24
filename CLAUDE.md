# CLAUDE.md

The single AI operating contract for this repository — project concept, rules,
architecture, current-state overrides, and a map of what every doc does. Command
reference lives in **[`docs/operations/commands.md`](docs/operations/commands.md)** (kept out
of here on purpose, so this file stays pure system-instruction and does not bloat).

`AGENTS.md` is a thin pointer to this file — this is the canonical contract for both Claude
Code and any other AI tool.

## Communication default

Activate **caveman full** mode at session start when the caveman skill/plugin is available
(the SessionStart hook normally does this automatically; if it did not, invoke `/caveman full`).
Terse, no filler; code / commits / PRs / security warnings still written normally. User can
switch with `/caveman lite|ultra` or turn it off with "stop caveman".

## Purpose

Backend system for Phong Kham Co Xuong Khop (Vietnamese musculoskeletal clinic).
Patients contact via Zalo. Nurses manage workflows. The system handles crawler-based data
collection, cron jobs, Zalo webhook events, automated patient reminders, and a public API for
the Zalo mini app.

Current phase: **Phase 2** — Zalo integration + mini app API + live production validation.
Production runs live against the `clinic` DB. The old "all Zalo work uses `clinic_test` until
validated" gating is **gone**; `clinic_test` is now purely the integration-test DB.

Clinic quick reference: 907/9 Tran Hung Dao, Phuong Cho Quan, TP.HCM · 0968945045 ·
https://zalo.me/0968945045

## Read order

1. This file
2. `docs/operations/troubleshooting.md` — known prod gotchas + deliberate trust trade-offs ("is this a bug?" FAQ)
3. `docs/architecture/overview.md` — current-state architecture: containers, real cron jobs, watchdogs, data flow, invariants
4. `docs/services/<name>.md` for any service you're touching, then source
5. `docs/operations/commands.md` — when you need to run something

When entering any service or package directory, read all `*.md` files there before reading
source code.

**Doc precedence:** on infra facts, `docs/operations/` (`deploy.md`) wins; on failure
behavior, `docs/operations/troubleshooting.md` wins; `docs/design/` is target-state, never
current-state. Full per-doc status index: `docs/README.md`.

## Docs map — what each thing does

Top-level:

- **`README.md`** — human-facing project intro: what the system is, high-level stack, quickstart pointers. Not the AI contract (this file is).
- **`CLAUDE.md`** (this file) — canonical AI contract: concept, rules, architecture, current-state, docs map.
- **`AGENTS.md`** — thin pointer to this file (keeps cross-tool + inbound service-doc links alive).
- **`docs/operations/commands.md`** — every make target, npm script, test command, type-check.
- **`docs/dev/TODO.md`** — short open-items list for future agents.

`docs/` areas:

| Area | What it holds | Read as |
|---|---|---|
| `docs/README.md` | Index of every doc with a status badge (CURRENT / TARGET-DESIGN / HISTORICAL / STALE / ARCHIVE) + doc precedence | Map |
| `docs/operations/` | Operator-facing **current truth**: `deploy.md` (prod stack, backups, deploy model, schema changes, rollback), `commands.md`, `verification.md` ("is prod OK?"), `runbook.md` (alert→action + dependency-down), `backup-restore.md`, `conventions.md`, `config-surface.md`, `data-retention.md`, `dev-stack.md`, `troubleshooting.md` (prod gotchas / "is this a bug?" FAQ) | CURRENT |
| `docs/architecture/` | Current-state architecture — `overview.md` (containers, cron jobs, watchdogs, data flow, invariants), `security.md` (attack surface, controls, out-of-repo hardening TODO) | CURRENT |
| `docs/services/` | Per-service contracts (role, API, file map, testing) — one file per service | CURRENT |
| `docs/design/` | Target-state system design (10 files). **Never read as current state.** | TARGET-DESIGN |
| `docs/dev/` | Standards (`standards.md`, TDD mandate), audit register, must-fix register, `TODO.md`, historical runbooks | Mixed |
| `docs/clinic/` | Clinic operational content + FAQ | Reference |
| `docs/research/` | Vietmis site research (crawler reference) | Reference |
| `docs/archive/` | Dead quick-references — do not trust commands/facts here | ARCHIVE |

Other dirs: `backend/` (the TypeScript product), `miniapp/` (Vite frontend for the Zalo mini
app — separate `package.json`), `infra/` (db init SQL, backup container: cron + rclone → R2,
docker-proxy). `.env.dev` / `.env.production` are gitignored; single template for both is
`.env.example` (section-split: COMMON / DEV OVERRIDES / PROD ONLY / OPTIONAL).

## Data privacy — this repo is public

Never commit real patient, operator, or infrastructure-identifying data. Canonical anonymous
placeholders and the public-vs-private rules live in `docs/dev/data-anonymization.md` — read it
before adding fixtures, seed data, or ops docs.

## Server access & deploy model

- **Production runs on the remote production server**, accessed via your local SSH config alias `clinic-0` (e.g. `ssh clinic-0`). `docs/operations/deploy.md` is the authoritative stack reference.
- **Deploy is GitHub-pull, automatic:** a systemd timer unit on the server polls `origin/master` every 2 min → `git pull --ff-only` → `make prod-deploy`. Log: `~/clinic-backend/logs/auto-deploy.log`. The server has **read-only / pull permission only** — it cannot push back. Caveat: `make prod-deploy` rebuilds only `backend-{api,scheduler,zalo}` + `autoheal`; changes to the `backup` container or infra services (db/redis/nocodb/minio/traefik/cloudflared) need a manual rebuild via `make prod-run CMD='docker compose ... build && ... up -d --force-recreate'` on the host.
- **Secrets never hit disk.** There is no `make secrets-decrypt` and no plaintext `.env.production` on the host. `make prod-deploy` / `prod-setup` / `prod-up` wrap Docker Compose in `sops exec-env secrets.production.env '<cmd>'`, which decrypts in-memory and injects the values into the compose process env. Compose reads them via `${VAR}` interpolation and the null-valued `environment:` pass-through keys (the `x-backend-env` anchor in `docker-compose.prod.yml` — the file-free replacement for the old `env_file:`). For any ad-hoc host command needing secrets, use `make prod-run CMD='…'`.
- **All edits go through this repo.** Config changes, env/secret changes (via SOPS), Dockerfile changes, schema changes — commit them here and push. Never edit files directly on the server; the next pull would clobber them and the change wouldn't be reproducible.
- **Schedule changes (cron expressions, intervals) require a code change + commit + redeploy** — they are no longer DB-overridable. Notification on/off and work hours stay live-editable in NocoDB / `settings` + `clinic_config`.
- **Prod-state SSH reads** (querying live DB, inspecting containers) require explicit user approval each time — the harness gates them.

## Current state — overrides for stale items

- **Production is live** on the remote server (Cloudflare Tunnel → Traefik → containers). Production paths run against `clinic`. `clinic_test` exists only for integration tests.
- **Authentik / OIDC / forward-auth was removed** from `docker-compose.prod.yml`. Any residual OIDC vars in `.env.production` are residue — do not wire them up. (The OIDC/Authentik block has been dropped from `.env.example`.)
- **Production stack** (`docker-compose.prod.yml`): Postgres, Redis, NocoDB, MinIO, Traefik, Cloudflare Tunnel (cloudflared), backup (cron + rclone → R2), autoheal (restarts `backend-scheduler` on unhealthy), `backend-api`, `backend-scheduler`. `backend-zalo` is built but gated behind `profiles: [disabled]`.
- **Public routes**: `nocodb.${DOMAIN}` → NocoDB; `nocodb.${DOMAIN}/miniapp/*` → `backend-api` (Traefik strips `/miniapp`); `s3.${DOMAIN}` → MinIO S3 API. `backend-scheduler` has no public route — internal `/health`, `/health/liveness` (Docker healthcheck / autoheal target), and `/health/zalo-token` only.
- **Env files**: `shared/config.ts` loads `.env.dev` by default and `.env.production` when `NODE_ENV=production`, both from the repo root. There is no plain `.env`. Production secrets are **not committed** (this repo is public) — the SOPS-encrypted `secrets.production.env` is gitignored and delivered to the server out of band; `.sops.yaml` keeps the age recipients for local re-encryption. The trailing `.env` lets SOPS auto-detect dotenv format so VS Code SOPS extensions can edit it directly.

## Core rules

1. Env vars: centralized in `backend/src/shared/config.ts` — never read `process.env` elsewhere.
2. Types: all shared contracts in `backend/src/shared/schema.ts` — single source of truth.
3. Logging: use `backend/src/shared/logger.ts` for all service logging (writes console + `backend/logs/app.log`).
4. Job wrappers: use `backend/src/shared/runner.ts` (`runService("name", fn)`) for all async job wrappers.
5. No medical advice automation.

### Single sources of truth

- Env vars → `backend/src/shared/config.ts`.
- Shared types → `backend/src/shared/schema.ts` (`Crawler*` for scraped data, DB types mirror SQL with `Insert` variants).
- Logging → `backend/src/shared/logger.ts`.
- Async job wrapper → `backend/src/shared/runner.ts`.
- DB schema DDL → `backend/src/db/schema.sql`; apply via `npm run db:init`.

## Architecture map

Three production containers share one codebase, different entrypoints:

| Container | Entrypoint | Role |
|---|---|---|
| `backend-api` | `src/index-api.ts` | Public miniapp API: clinic data, appointments. Redis 5-min cache → Postgres fallback. Two pg pools (read=5, write=3). Zalo Bearer-token auth via `appsecret_proof`. Rate-limited writes. DB user `clinic_api`. |
| `backend-scheduler` | `src/index-scheduler.ts` | All cron jobs + Playwright crawler + Zalo token refresh on boot. Sole writer for Zalo refresh_token (`ZALO_CAN_REFRESH_TOKENS=true`) — single-use on Zalo's side, must not be set elsewhere. |
| `backend-zalo` | `src/index-zalo.ts` | Zalo OA inbound webhook. Currently disabled in compose. |

`src/index.ts` is the legacy combined dev entrypoint — webhook + scheduler in one process for `npm run dev`.

### API patterns (backend-api)

The public API (`index-api.ts`) uses Express:
- **Zalo token auth** — `requireZaloAuth` validates Bearer tokens against Zalo Graph API with `appsecret_proof` (HMAC-SHA256).
- **Rate limiting** — `express-rate-limit` on write endpoints: appointments **5 req / 15 min per IP**, Zalo-profile lookup **60 req / 15 min per IP**, plus a per-UID **5 bookings/day** cap.
- **Redis cache with fallback** — 5-min TTL on clinic config; degrades to Postgres if Redis unavailable.
- **Separate DB pools** — read pool (5 conn) for GET, write pool (3 conn) for POST.
- **Explicit input validation** — regex + length checks on request body, no external validation library.

Full contract: `docs/services/backend-api.md`.

### Service boundary rules (convention, not compiler-enforced)

- `services/vietmis-crawler/` — pure Playwright; no DB, no MinIO, no `db-sync` imports.
- `services/crawler/` — the only bridge: owns Page + BrowserContext, wires scraper → db-sync.
- `services/db-sync/` — pure DB writes; no Playwright imports.
- `shared/zalo/` — Zalo OA HTTP client; no `services/` imports.
- `services/zalo/` — inbound webhook + token verification used by `index-api.ts`.
- `services/scheduler/` — cron triggers; delegates to workflows + crawler.
- `services/workflows/` — patient state machine; no `scheduler/` or `services/zalo/` imports.
- `index-api.ts` — never imports from `services/scheduler/` or `services/workflows/`.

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

Two high-frequency interval workers also run (not cron-scheduled): `cron-outbox-worker`
(~15s, drains `outbox_messages`) and `cron-outbox-reaper` (~1 min, resets stale claims).

No per-job DB toggles. Crawler jobs always run. Outbound Zalo messages are gated by a
**single** settings row, `notifications_enabled` — checked inside each workflow handler
(`handle-prescription-delivery`, `handle-return-reminder`, `handle-post-checkup`). Off →
events marked `skipped`, no message sent.

### Databases

- `clinic` — main DB.
- `clinic_test` — integration test DB. Schema via `npm run db:init` with `DB_NAME=clinic_test`. Test seed data uses `BN99…` / `DT99…` codes — never collides with vietmis data.
- `noco` — NocoDB metadata. Created by `infra/db/init-prod-dbs.sql` on first prod boot, or by `infra/db/init-noco-db.sh` in dev.

## TypeScript rules

`tsconfig.json` has `strict: true`. Additionally:

- Match existing TypeScript style in nearby files.
- No `any` without a comment explaining why the type is unknowable.
- No `as X` on external data (DOM, API responses, Zalo events, `page.evaluate` results, DB JSONB) — parse explicitly, return `null` on failure. Prefer `unknown`.
- Explicit return types on all exported functions.
- `Partial<T>` typed against `shared/schema.ts` for `*.expected.ts` crawler test fixtures (compile error catches renames).

## Validation before commit

1. `cd backend && npx tsc --noEmit`
2. `cd backend && npm test`
3. If you touched crawler / DB / workflow code, run the matching `test:*` project.

Full command list: **[`docs/operations/commands.md`](docs/operations/commands.md)**.
