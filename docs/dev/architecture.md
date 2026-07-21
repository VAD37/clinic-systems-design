---
name: system-architecture
description: Repository map, service boundaries, cron jobs, workflow state machine, and test database setup for clinic-backend.
---

# System Architecture

> Status: STALE — DO NOT TRUST. See `CLAUDE.md` "Architecture map" instead.

> **Why stale:** the cron-job table below (5 jobs with `clinic_config` DB toggles) and the
> "`patient_workflows` = source of truth" claims are pre-rewrite fiction — flagged in
> [`audit.md`](audit.md) DATA-10 and never fixed. Reality: 6 code-baked jobs in
> `backend/src/services/scheduler/scheduler.ts` (no DB toggles, redeploy to change), and
> workflow state is derived from `patient_workflow_events`. A current-state rewrite lands
> in `docs/architecture/` (resilience-roadmap Task A.3). Until then trust `CLAUDE.md` and
> source. The repository-map and service-boundary sections are roughly right but unverified.

---

## Repository map

| Path | Purpose |
|---|---|
| `AGENTS.md` | AI operating contract |
| `README.md` | Human onboarding, command matrix |
| `Makefile` | Infra + secrets shortcuts (prod compose, sops) |
| `docker-compose.prod.yml` | Production stack: full services |
| `.sops.yaml` | SOPS recipients for encrypted env files |
| `.env.example` | Dev env var definitions |
| `.env.example.prod` | Production env var definitions |
| `infra/db/init-prod-dbs.sql` | Creates `noco` + `authentik` DBs on first Postgres boot |
| `.github/copilot-instructions.md` | Workspace-level AI instructions |
| `.github/skills/ts-backend-dev/SKILL.md` | TypeScript coding skill for this repo |
| `backend/package.json` | npm scripts — source of truth for backend commands |
| `backend/src/index-api.ts` | Public API entrypoint (prod: `backend-api` container) — see [docs/services/backend-api.md](../services/backend-api.md) |
| `backend/src/index-zalo.ts` | Zalo webhook server entrypoint (prod: `backend-zalo` container) |
| `backend/src/index-scheduler.ts` | Scheduler + crawler entrypoint (prod: `backend-scheduler` container) |
| `backend/src/db/` | DB client, schema SQL, init script |
| `backend/src/shared/schema.ts` | **Single source of truth** for all types |
| `backend/src/shared/config.ts` | All env var access — never read `process.env` elsewhere |
| `backend/src/shared/zalo/` | Zalo API library (send, contacts) — see [docs/services/zalo-library.md](../services/zalo-library.md) |
| `backend/src/shared/db/` | Type-safe DB operation helpers (workflows, patients, prescriptions) |
| `backend/src/services/vietmis-crawler/` | Pure Playwright scraper — see [docs/services/vietmis-crawler.md](../services/vietmis-crawler.md) |
| `backend/src/services/crawler/` | Migration + refresh orchestrator — see [docs/services/crawler.md](../services/crawler.md) |
| `backend/src/services/db-sync/` | Typed structs → SQL — see [docs/services/db-sync.md](../services/db-sync.md) |
| `backend/src/services/zalo/` | Zalo inbound webhook — see [docs/services/zalo-webhook.md](../services/zalo-webhook.md) |
| `backend/src/services/scheduler/` | Cron triggers — see [docs/services/scheduler.md](../services/scheduler.md) |
| `backend/src/services/workflows/` | Patient workflow runners — see [docs/services/workflows.md](../services/workflows.md) |

---

## Service boundaries

```
vietmis.vn
    │
    ▼
vietmis-crawler/    Pure Playwright scraper → typed structs (no DB/MinIO)
    │
    ▼
crawler/            Only bridge: wires scraper → db-sync; owns Page + BrowserContext
    │
    ▼
db-sync/            Pure DB writes → Postgres + MinIO (no Playwright)

shared/zalo/        Zalo OA API client (send, contacts) — no domain logic
services/zalo/      Inbound webhook → admin commands; token verification for mini app
services/scheduler/ Cron timers → delegates to workflows/ and crawler/
services/workflows/ Patient state machine → uses shared/zalo/ + shared/db/

index-api.ts        Public API for Zalo mini app (GET clinic data, POST appointments)
                    Redis cache → Postgres fallback; Zalo token auth; rate limiting
```

**Hard rules:**
- `vietmis-crawler/` never imports from `db-sync/`
- `db-sync/` never imports Playwright
- `shared/zalo/` never imports from `services/`
- `workflows/` never imports from `scheduler/` or `services/zalo/`
- `index-api.ts` never imports from `services/scheduler/` or `services/workflows/`

---

## Cron jobs

**5 jobs active.** Toggle any without restart:

```sql
UPDATE clinic_config SET value='false' WHERE key='cron_sync_patients_enabled';
```

| Job key | Cadence | Status | Toggle key |
|---|---|---|---|
| `cron-sync-patients` | Daily 02:00 VN | Active | `cron_sync_patients_enabled` |
| `cron-poll-new-patients` | Every 5 min | Active | `cron_poll_new_patients_enabled` |
| `cron-reminder-check` | Daily 15:00 VN | Stub | `cron_reminder_check_enabled` |
| `cron-post-exam-check` | Daily 16:00 VN | Stub | `cron_post_exam_check_enabled` |
| `cron-admin-digest` | Daily 14:00 VN | Stub | `cron_admin_digest_enabled` |

---

## Workflow state machine

- **`patient_workflows`** table = source of truth for all patient pipeline state
- **`clients.tags`** = derived cache of `patient_workflows` statuses (for fast cron index scans)
- Each workflow row: `patient_id → clients.id`, `workflow` (checkin/post_exam/reminder), `stage`, `status`
- Admin controls via plain SQL or NocoDB grid — no deploy needed
- NocoDB: link `patient_workflows.patient_id → clients` for inline patient display

See [docs/services/workflows.md](../services/workflows.md) for full stage details.

---

## Test database (`clinic_test`)

A separate `clinic_test` Postgres database is used for integration tests.
Same host/user/password as main DB. Schema initialized via `npm run db:init:test`.

Setup (one-time):
```bash
psql -U $DB_USER -h $DB_HOST -c "CREATE DATABASE clinic_test;"
cd backend && npm run db:init:test
```

Test scripts use `cross-env DB_NAME=clinic_test` prefix. All test seed data uses
`BN99...` / `DT99...` codes — never clashes with real vietmis data.

---

## Command source of truth

When command behavior changes, update in this order:

1. `Makefile`, `docker-compose.prod.yml`, `backend/package.json`
2. `README.md`
3. `AGENTS.md` only if AI behavior assumptions changed
