# AGENTS.md

This is the canonical AI operating contract for this repository.

## Read Order

1. [AGENTS.md](AGENTS.md) (this file)
2. [.github/copilot-instructions.md](.github/copilot-instructions.md)
3. [.github/skills/ts-backend-dev/SKILL.md](.github/skills/ts-backend-dev/SKILL.md) — for all coding tasks in this repo
4. [README.md](README.md) — human onboarding and command matrix
5. Service README for the area you are working in (see [Service READMEs](#service-readmes) below)

## Project Purpose

Backend system for a small Vietnamese musculoskeletal clinic (Phong Kham Co Xuong Khop).
Patients contact via Zalo. Nurses manage workflows. The system supports crawler-based data collection,
backend services, and future reminders/automation.

## Current Phase

Phase 2 (active): Zalo integration + live production validation.

- Backend foundations and crawler complete
- Production deployment live on Linux — daily/hourly cron jobs awaiting real-time validation
- RPI4 self-hosting delayed (hardware parts pending) — Linux VM is the current prod target
- **Active work: Zalo integration** — test message → webhook → ZBS template → full DB integration
  - All Zalo work must use `clinic_test` DB until validated end-to-end
- Stage 1 docs are archived under `docs/archive/`
- Dev stack: Postgres + NocoDB via `docker-compose.dev.yml`
- Production stack: full services (Traefik, Authentik, MinIO, cloudflared) via `docker-compose.prod.yml`
- Backend runs as two separate containers in prod: `backend-zalo` (webhook) and `backend-scheduler` (cron + crawler)

## Repository Map

| Path | Purpose |
|---|---|
| [AGENTS.md](AGENTS.md) | AI operating contract (this file) |
| [README.md](README.md) | Human onboarding, command matrix |
| [Makefile](Makefile) | All `make` shortcuts — source of truth for commands |
| [docker-compose.dev.yml](docker-compose.dev.yml) | Dev stack: Postgres + NocoDB |
| [docker-compose.prod.yml](docker-compose.prod.yml) | Production stack: full services |
| [.env.example](.env.example) | Dev env var definitions |
| [.env.example.prod](.env.example.prod) | Production env var definitions |
| [infra/db/init-prod-dbs.sql](infra/db/init-prod-dbs.sql) | Creates `noco` + `authentik` DBs on first Postgres boot |
| [infra/authentik/blueprints/clinic.yaml](infra/authentik/blueprints/clinic.yaml) | Authentik OIDC setup — admins group, OAuth2 provider (kept for future use) |
| [.github/copilot-instructions.md](.github/copilot-instructions.md) | Workspace-level AI instructions |
| [.github/skills/ts-backend-dev/SKILL.md](.github/skills/ts-backend-dev/SKILL.md) | TypeScript coding skill for this repo |
| [backend/package.json](backend/package.json) | npm scripts — source of truth for backend commands |
| [backend/src/index-zalo.ts](backend/src/index-zalo.ts) | Zalo webhook server entrypoint (prod: `backend-zalo` container) |
| [backend/src/index-scheduler.ts](backend/src/index-scheduler.ts) | Scheduler + crawler entrypoint (prod: `backend-scheduler` container) |
| [backend/src/db/](backend/src/db/) | DB client, schema SQL, init script |
| [backend/src/shared/](backend/src/shared/) | Config, logger, runner, schema types, shared libraries |
| [backend/src/shared/schema.ts](backend/src/shared/schema.ts) | **Single source of truth** for all types |
| [backend/src/shared/config.ts](backend/src/shared/config.ts) | All env var access — never read `process.env` elsewhere |
| [backend/src/shared/zalo/](backend/src/shared/zalo/) | Zalo API library (send, contacts) — no service knowledge |
| [backend/src/shared/db/](backend/src/shared/db/) | Type-safe DB operation helpers (workflows, patients, prescriptions) |
| [backend/src/services/vietmis-crawler/](backend/src/services/vietmis-crawler/) | Pure Playwright scraper — HTML → typed structs, no DB/MinIO — see [AGENTS.md](backend/src/services/vietmis-crawler/AGENTS.md) |
| [backend/src/services/crawler/](backend/src/services/crawler/) | Migration + refresh orchestrator — wires vietmis-crawler → db-sync — see [AGENTS.md](backend/src/services/crawler/AGENTS.md) |
| [backend/src/services/db-sync/](backend/src/services/db-sync/) | Typed structs → SQL (no Playwright) — see [AGENTS.md](backend/src/services/db-sync/AGENTS.md) |
| [backend/src/services/zalo/](backend/src/services/zalo/) | Zalo inbound webhook only — see [AGENTS.md](backend/src/services/zalo/AGENTS.md) |
| [backend/src/services/scheduler/](backend/src/services/scheduler/) | Cron/interval triggers — see [AGENTS.md](backend/src/services/scheduler/AGENTS.md) |
| [backend/src/services/workflows/](backend/src/services/workflows/) | Patient workflow stage runners — see [AGENTS.md](backend/src/services/workflows/AGENTS.md) |
| [docs/clinic/](docs/clinic/) | Clinic info, FAQs |
| [docs/dev/](docs/dev/) | Dev workflows, backend overview |
| [docs/agents/](docs/agents/) | Research/archive notes (not canonical runbook) |

## Service READMEs

Each service has a README explaining file responsibilities, data flow, and testing patterns.
Read the relevant one before writing or changing code in that service.

| Service | AGENTS.md | Status |
|---|---|---|
| vietmis-crawler | [backend/src/services/vietmis-crawler/AGENTS.md](backend/src/services/vietmis-crawler/AGENTS.md) | Active |
| db-sync | [backend/src/services/db-sync/AGENTS.md](backend/src/services/db-sync/AGENTS.md) | Active |
| zalo (inbound webhook) | [backend/src/services/zalo/AGENTS.md](backend/src/services/zalo/AGENTS.md) | Scaffold |
| scheduler (cron triggers) | [backend/src/services/scheduler/AGENTS.md](backend/src/services/scheduler/AGENTS.md) | Active |
| workflows | [backend/src/services/workflows/AGENTS.md](backend/src/services/workflows/AGENTS.md) | In progress |

### Shared Libraries (not services — no routes, no timers)

| Library | Path | Purpose |
|---|---|---|
| Zalo API | [backend/src/shared/zalo/](backend/src/shared/zalo/) | sendText, sendTemplate, lookupByPhone |
| DB operations | [backend/src/shared/db/](backend/src/shared/db/) | Type-safe upserts for patients, prescriptions, workflows |

---

## Non-Negotiable Rules

1. Keep env var access centralized in [backend/src/shared/config.ts](backend/src/shared/config.ts) — never read `process.env` elsewhere.
2. Keep shared type contracts in [backend/src/shared/schema.ts](backend/src/shared/schema.ts) — single source of truth.
3. Use [backend/src/shared/logger.ts](backend/src/shared/logger.ts) for all service logging.
4. Use [backend/src/shared/runner.ts](backend/src/shared/runner.ts) for async job wrappers.
5. No medical advice automation.

---

## TDD Mandate

**Write tests before or alongside implementation — never after.**

Two levels of tests are required:

### Level 1 — Unit tests (fast, no infra)

Required for:
- Every function in `parse-utils.ts`
- Every `toDbInsert()` or transform function
- Command dispatch logic in `webhook.ts`
- Any pure function with branching logic or edge cases

**How:**
- Use vitest: `npm install -D vitest`, add `"test": "vitest run"` to [backend/package.json](backend/package.json)
- Files: `__tests__/{module}.test.ts` next to the source file (e.g. `services/crawler/__tests__/parse-utils.test.ts`)
- Run: `npm test` from `backend/`

**Pattern:** Write a failing test → write the minimum implementation → confirm it passes.
Even two or three test cases (happy path + null/empty + bad input) beats no test at all.

### Level 2 — Integration tests (requires live infra)

Required for:
- Any new scraper function (browser + live session)
- Any DB upsert function (Postgres)
- Any MinIO upload function

**How:**
- Create `integration/run-{name}-test.ts` + `integration/{name}.expected.ts` (see [crawler/integration/](backend/src/services/crawler/integration/) for examples — pattern documented in [crawler/AGENTS.md](backend/src/services/crawler/AGENTS.md))
- `.expected.ts` files use `Partial<T>` typed against [shared/schema.ts](backend/src/shared/schema.ts) types — compile error if a field is renamed
- Test runner logs PASS ✓ / FAIL ✗ per field with actual vs expected; exits 1 on failure

**Escalation rule:** If a scraper change breaks an `.expected.ts` assertion, investigate the
site change before updating the expected values. Expected values are ground truth.

### What not to do

- Do not skip tests because "it's just a small change" — small changes to parse-utils break migrations silently.
- Do not use `.json` files for expected values — TypeScript files catch renames at compile time.
- Do not write integration tests for pure functions — they are slower and hide the real contract.

---

## TypeScript Standards

[backend/tsconfig.json](backend/tsconfig.json) enforces `"strict": true`. Additionally:

| Rule | Detail |
|---|---|
| No `any` without a comment | Explain why the type is unknowable |
| No `as X` on external data | DOM, API responses, Zalo events — parse explicitly, return `null` on failure |
| `unknown` over `any` | For untyped external data: Zalo events, DB JSONB, `page.evaluate` results |
| Explicit return types | On all exported functions |
| `Partial<T>` in expected files | Never use raw object literals in `.expected.ts` without a type annotation |
| Type-check before commit | `cd backend && npx tsc --noEmit` |

## Current Service Status

- `services/vietmis-crawler/`: active. Patient + prescription migration complete. FK columns added in v0.5.0.
- `services/db-sync/clients.ts`: active. Syncs vietmis_patients → clients after each crawl.
- `services/zalo/webhook.ts`: **active development**. Inbound webhook + admin command dispatch. Next: end-to-end test with live Zalo OA.
- `services/scheduler/`: 5 jobs deployed (sync-patients, poll-new-patients, reminder-check, post-exam-check, admin-digest). Live cron validation pending.
- `services/workflows/`: in progress. post-exam workflow (medicine_delivery → return_reminder → post_checkup).
- `shared/zalo/`: send.ts + contacts.ts (Zalo OA API client). Next: integration test against `clinic_test` DB.
- `shared/db/`: workflows.ts + patients.ts + prescriptions.ts (type-safe DB helpers).
- Schema: v0.5.0 — `patient_workflows` is source of truth; `clients.tags` = derived cache.

## Cron Jobs (v0.5.0)

| Job | Cadence | Status | Toggle key |
|-----|---------|--------|------------|
| `cron-sync-patients` | Daily (02:00 VN) | Active | `cron_sync_patients_enabled` |
| `cron-poll-new-patients` | Every 5 min | Active | `cron_poll_new_patients_enabled` |
| `cron-reminder-check` | Daily (15:00 VN) | Stub | `cron_reminder_check_enabled` |
| `cron-post-exam-check` | Daily (16:00 VN) | Stub | `cron_post_exam_check_enabled` |
| `cron-admin-digest` | Daily (14:00 VN) | Stub | `cron_admin_digest_enabled` |

Toggle any job without restart: `UPDATE clinic_config SET value='false' WHERE key='cron_..._enabled';`

## Workflow Architecture (v0.5.0)

- **`patient_workflows`** table = source of truth for all patient pipeline state
- **`clients.tags`** = derived cache of `patient_workflows` statuses (for fast cron index scans)
- Each workflow row: `patient_id → clients.id`, `workflow` (checkin/post_exam/reminder), `stage`, `status`
- Admin controls via plain SQL or NocoDB grid — no deploy needed
- NocoDB: link `patient_workflows.patient_id → clients` for inline patient display

## Test Database

A separate `clinic_test` Postgres database is used for integration tests.
Same host/user/password as main DB. Schema initialized via `npm run db:init:test`.

Setup (one-time):
```bash
psql -U $DB_USER -h $DB_HOST -c "CREATE DATABASE clinic_test;"
cd backend && npm run db:init:test
```

Test scripts use `cross-env DB_NAME=clinic_test` prefix. All test seed data uses
`BN99...` / `DT99...` codes — never clashes with real vietmis data.

**TODO**: Migrate existing `integration/run-*.ts` tests from live vietmis crawls to
`clinic_test` with static seed data. Priority: run-migration-test, run-db-refresh-test.

## Source Of Truth For Commands

Read these files first before updating docs:

1. [Makefile](Makefile)
2. [docker-compose.dev.yml](docker-compose.dev.yml)
3. [docker-compose.prod.yml](docker-compose.prod.yml)
4. [backend/package.json](backend/package.json)

Sync order when commands change:

1. Update source files above
2. Update [README.md](README.md)
3. Update [AGENTS.md](AGENTS.md) only if behavior assumptions changed

## Where Older Agent Notes Live

- `docs/agents/` stores findings, feedback, and archived guidance.
- Canonical active customization now lives in `.github/`.

## Clinic Quick Reference

| Field | Value |
|---|---|
| Name | Phong Kham Co Xuong Khop |
| Address | 907/9 Tran Hung Dao, Q5, TP.HCM |
| Hotline | 0968945045 |
| Zalo OA | https://zalo.me/0968945045 |
| Clinic docs | `docs/clinic/faq.md` |
