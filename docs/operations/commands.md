# Commands

> Command reference for the clinic-backend repo — make targets, backend npm scripts,
> tests, type-check. Extracted out of `CLAUDE.md` to keep the root contract lean.
> `CLAUDE.md` links here; this file is the authoritative command list.

The Makefile is **infra-only** (Docker compose orchestration). All app commands run from
`backend/` via npm. Do not add make targets for app-level work — extend
`backend/package.json` instead.

## Make targets that exist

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

A LAN-only dev/debug compose stack (`docker-compose.dev.yml`, driven by the `dev-*` make
targets above) exists for integration and debugging — see `docs/operations/dev-stack.md`.
The lightweight local loop is still `cd backend && npm run dev` (tsx watch on `src/index.ts`)
against an externally-provided Postgres/NocoDB/MinIO/Redis. Both are valid: reach for the dev
stack when you need the full containerized environment, and `npm run dev` for a fast edit loop.

Older docs and muscle memory reference make targets that are **not** in the current Makefile
(`make setup`, `make dev`, `make logs`, `make down`, `make db-init`, `make noco-bootstrap`,
`make scout`, `make crawl-*`, `make clean`, `make dev-api`,
`make prod-blueprint/migrate/up/down/logs/db-init/db-create/restart-auth/noco-bootstrap`).
They don't exist — run the underlying `docker compose` or `cd backend && npm run …` instead.
(The `dev-*` targets above are the real ones.)

## Backend npm scripts (`cd backend && …`)

- Entrypoints: `npm run dev` (tsx watch on `src/index.ts`, the legacy combined dev server), `npm run build`, `npm run start:api`, `npm run start:scheduler`, `npm run start:zalo`.
- DB: `npm run db:init`, `npm run db:sync-config`, `npm run noco:bootstrap`, `npm run noco:sync`, `npm run migrate:workflow`.
- Crawler/migrations: `npm run crawler -- --action=<scout|debug|scrape-patient-details|scrape-presc-details|migrate-patients|migrate-prescriptions|refresh-patients|full-refresh|...>`, plus shortcuts `migrate:patients`, `migrate:prescriptions`, `migrate:medicines`, `refresh:patients`, `refresh:prescriptions`, `refresh:full`, `scheduler:once`, and the browser-free `crawler:http-bootstrap`.
- Zalo helpers: `npm run zalo:auth`, `npm run zalo:lookup`, `npm run zbs:template`.
- Reports: `npm run report:patient`, `npm run report:db`.

## Tests (vitest, named projects in `backend/vitest.config.ts`)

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

`integration`, `workflows`, and `crawler` projects use a global setup
(`tests/setup/setup-db.ts`) that requires Postgres reachable. They run sequentially in a
single fork (shared DB).

Single file: `cd backend && npx vitest run --project=unit path/to/file.test.ts`.

## Type-check (run before commit)

`cd backend && npx tsc --noEmit`

## Validation before commit

1. `cd backend && npx tsc --noEmit`
2. `cd backend && npm test`
3. If you touched crawler / DB / workflow code, run the matching `test:*` project.
