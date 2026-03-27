# Clinic Backend

Backend system for Phong Kham Co Xuong Khop (Musculoskeletal and Spine Clinic, Q5 HCMC).

Current stage focuses on crawler + backend foundations.

## Prerequisites

| Tool | Version | Purpose |
|---|---|---|
| Docker Desktop | latest | Runs Postgres + NocoDB |
| Node.js | 22+ | Runs backend scripts locally |
| npm | 10+ | Package manager |

## First-Time Setup

1. Create env file.

```bash
cp .env.example .env
```

2. Fill required variables in `.env`.

- `DB_PASSWORD`
- `ADMIN_USER`
- `ADMIN_PASSWORD`
- `NC_AUTH_JWT_SECRET`
- `VIETMIS_USER` and `VIETMIS_PASS` (required for crawler actions)

3. Run setup.

```bash
make setup
```

`make setup` installs backend deps, starts local containers, and runs `db:init`.

4. Register clinic DB in NocoDB (one-time, manual UI).

- Open http://localhost:8010
- Login with NocoDB admin credentials from `.env`
- Create Base -> Connect to existing database -> Postgres
- Use clinic database credentials from `.env`

## Daily Workflow

```bash
make dev      # start db + nocodb
make logs     # tail compose logs
make down     # stop services
```

Backend service and crawler run locally from `backend/` scripts, not from compose in current phase.

## Command Matrix

### Make targets

```bash
make setup
make dev
make down
make logs
make db-init
make noco-bootstrap
make scout
make crawl-debug
make crawl-activities
make xhr-map
make crawl-patients-300
make crawl-prescriptions-500
make crawl-battle-test
make clean
```

### Backend npm scripts

```bash
cd backend
npm run dev
npm run build
npm run start
npm run db:init
npm run noco:bootstrap
npm run crawler -- --action=<action>
```

### Current crawler actions

```bash
cd backend
npm run crawler -- --action=debug
npm run crawler -- --action=snapshot-activities
npm run crawler -- --action=scout
npm run crawler -- --action=probe
npm run crawler -- --action=xhr-map
npm run crawler -- --action=scrape-presc-details --codes=DT260323001
npm run crawler -- --action=scrape-presc-details --discover=html --limit=500
npm run crawler -- --action=debug-presc-details --codes=DT260323001
npm run crawler -- --action=scrape-prescriptions --limit=500 --output=prescriptions-500
npm run crawler -- --action=scrape-patient-details --codes=BN990000005
npm run crawler -- --action=scrape-patient-details --limit=300
npm run crawler -- --action=debug-patient-details --codes=BN990000005
npm run crawler -- --action=debug-inspect
npm run crawler -- --action=migrate-patients [--limit=N] [--batch-size=N] [--cleanup]
npm run crawler -- --action=refresh-patients [--days=N] [--dry-run]
npm run crawl:patients:300
npm run crawl:prescriptions:500
npm run crawl:battle-test
npm run migrate:patients
npm run refresh:patients
```

### Integration tests

```bash
cd backend
npm run test:infra                          # DB + MinIO reachable
npm run test:crawler:pagination             # pagination counts
npm run test:crawler:paginate-40            # collect 40 patient codes
npm run migrate:test:40                     # migrate 40 patients end-to-end
```

Battle-test output files:
- `backend/exports/patients-300.xlsx`
- `backend/exports/prescriptions-500.xlsx`
- `backend/exports/prescription-items-500.xlsx`

## Project Structure

| Path | Purpose |
|---|---|
| [AGENTS.md](AGENTS.md) | AI operating contract |
| [Makefile](Makefile) | All `make` shortcuts |
| [docker-compose.dev.yml](docker-compose.dev.yml) | Dev stack: Postgres + NocoDB |
| [.env.example](.env.example) | All env var definitions |
| [backend/package.json](backend/package.json) | npm scripts |
| [backend/src/index.ts](backend/src/index.ts) | Express entrypoint + cron startup |
| [backend/src/db/](backend/src/db/) | DB client, schema SQL, init script |
| [backend/src/shared/schema.ts](backend/src/shared/schema.ts) | Single source of truth for all types |
| [backend/src/shared/config.ts](backend/src/shared/config.ts) | Centralized env access |
| [backend/src/shared/logger.ts](backend/src/shared/logger.ts) | Logging |
| [backend/src/shared/runner.ts](backend/src/shared/runner.ts) | Async job wrapper |
| [backend/src/services/crawler/](backend/src/services/crawler/) | Playwright crawler — [AGENTS.md](backend/src/services/crawler/AGENTS.md) |
| [backend/src/services/zalo/](backend/src/services/zalo/) | Zalo webhook — [AGENTS.md](backend/src/services/zalo/AGENTS.md) |
| [backend/src/services/cron/](backend/src/services/cron/) | Cron scheduler — [AGENTS.md](backend/src/services/cron/AGENTS.md) |
| [docs/clinic/](docs/clinic/) | Clinic info, FAQs |
| [docs/dev/](docs/dev/) | Dev workflows |

## Known Gaps (Current Phase)

- Zalo command handlers are not fully implemented.
- Scheduler jobs are still scaffold-level.
- NocoDB datasource bootstrap via API is still unstable; use UI path.
- Production deployment workflow is not finalized in this branch.

## AI Customization Files

| File | Purpose |
|---|---|
| [AGENTS.md](AGENTS.md) | Canonical AI operating contract |
| [.github/copilot-instructions.md](.github/copilot-instructions.md) | Workspace-level AI instructions |
| [.github/skills/ts-backend-dev/SKILL.md](.github/skills/ts-backend-dev/SKILL.md) | TypeScript backend coding skill |
| [.github/agents/project-docs-maintainer.agent.md](.github/agents/project-docs-maintainer.agent.md) | Docs maintenance agent |

## Command Maintenance Rule

When command behavior changes, update in this order:

1. [Makefile](Makefile), [docker-compose.dev.yml](docker-compose.dev.yml), [backend/package.json](backend/package.json)
2. [README.md](README.md)
3. [AGENTS.md](AGENTS.md) only if behavior assumptions changed
