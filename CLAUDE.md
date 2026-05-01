# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

## Read order

1. This file
2. `AGENTS.md` (canonical AI contract — note the stale items called out below)
3. `docs/dev/architecture.md` for service boundaries
4. `docs/services/<name>.md` for any service you're touching, then source

When entering any service or package directory, read all `*.md` files there before reading source code.

## Current state — overrides for stale items

- **Production is live** on RPI4 (Cloudflare Tunnel → Traefik → containers). AGENTS.md still says "Phase 2 — all Zalo work uses `clinic_test` until validated"; that gating is no longer in effect. Production paths run against `clinic`. `clinic_test` exists only for integration tests.
- **Authentik / OIDC / forward-auth was removed** from `docker-compose.prod.yml`. The OIDC vars in `.env.example.prod` and `.env.production` are residue — do not wire them up.
- **Production stack** (`docker-compose.prod.yml`): Postgres, Redis, NocoDB, MinIO, Traefik, Cloudflare Tunnel (cloudflared), backup (cron + rclone → R2), `backend-api`, `backend-scheduler`. `backend-zalo` is built but gated behind `profiles: [disabled]`.
- **Public routes**: `pk.${DOMAIN}` → NocoDB; `pk.${DOMAIN}/miniapp/*` → `backend-api` (Traefik strips `/miniapp`); `pks3.${DOMAIN}` → MinIO S3 API. `backend-scheduler` has no public route — internal `/health` and `/health/zalo-token` only.
- **Env files**: `shared/config.ts` loads `.env.dev` by default and `.env.production` when `NODE_ENV=production`, both from the repo root. There is no plain `.env`. Production secrets are also committed encrypted as `secrets.production.env` (SOPS + age, recipients in `.sops.yaml`). The trailing `.env` lets SOPS auto-detect dotenv format so VS Code SOPS extensions can edit it directly.

## Commands

The Makefile is **infra-only** (Docker compose orchestration). All app commands run from `backend/` via npm. Do not add make targets for app-level work — extend `backend/package.json` instead.

### Make targets that exist

```
make secrets-encrypt    # .env.production -> secrets.production.env (commit the encrypted file)
make secrets-decrypt    # secrets.production.env -> .env.production (run on clinic-0 before deploy)
make secrets-edit       # in-place edit of secrets.production.env via $EDITOR
make prod-setup         # one-shot prod bring-up on RPI
make prod-deploy        # rebuild + restart backend-zalo, backend-scheduler, backend-api
make prod-deploy-api    # rebuild + restart backend-api only
make prod-cache-bust    # DEL clinic:config:v1 in Redis
```

There is no dev compose stack any more. Local dev runs `cd backend && npm run dev` (tsx watch on `src/index.ts`) against an externally-provided Postgres/NocoDB/MinIO/Redis.

The README still lists many targets that are **not** in the current Makefile (`make setup`, `make dev`, `make logs`, `make down`, `make db-init`, `make noco-bootstrap`, `make scout`, `make crawl-*`, `make clean`, `make dev-api`, `make prod-blueprint/migrate/up/down/logs/db-init/db-create/restart-auth/noco-bootstrap`). Don't trust those — run the underlying `docker compose` or `cd backend && npm run …` instead.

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

### Cron jobs (toggle in `clinic_config`, no restart needed)

| Key | Cadence | Status |
|---|---|---|
| `cron_sync_patients_enabled` | daily 02:00 VN | active |
| `cron_poll_new_patients_enabled` | every 5 min | active |
| `cron_reminder_check_enabled` | daily 15:00 VN | stub |
| `cron_post_exam_check_enabled` | daily 16:00 VN | stub |
| `cron_admin_digest_enabled` | daily 14:00 VN | stub |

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
- `docs/services/` — service contracts (role, API, file map, testing).
- `docs/dev/` — architecture, standards, local + prod dev guides.
- `docs/clinic/`, `docs/research/` — operational and crawler reference content.
- `infra/` — db init SQL, backup container (cron + rclone → Cloudflare R2), docker-proxy.
- `.env.dev`, `.env.production` — gitignored. Templates: `.env.example`, `.env.example.prod`.
