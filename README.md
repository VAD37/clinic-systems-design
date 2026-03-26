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
npm run crawl:patients:300
npm run crawl:prescriptions:500
npm run crawl:battle-test
```

Battle-test output files:
- `backend/exports/patients-300.xlsx`
- `backend/exports/prescriptions-500.xlsx`
- `backend/exports/prescription-items-500.xlsx`

## Project Structure

```text
/
|- AGENTS.md
|- README.md
|- Makefile
|- docker-compose.dev.yml
|- .env.example
|- .github/
|  |- copilot-instructions.md
|  |- agents/
|  |- instructions/
|  |- skills/
|- backend/
|  |- package.json
|  |- src/
|     |- index.ts
|     |- db/
|     |- shared/
|     |- services/crawler/
|     |- services/zalo/
|     |- services/cron/
|- docs/
|  |- clinic/
|  |- dev/
|  |- agents/
```

## Architecture Snapshot

- `backend/src/index.ts`: Express server entrypoint + scheduler startup.
- `backend/src/services/crawler/`: Playwright crawler CLI actions.
- `backend/src/services/zalo/webhook.ts`: Zalo webhook scaffold.
- `backend/src/services/cron/scheduler.ts`: cron scaffold.
- `backend/src/shared/config.ts`: centralized env access.
- `backend/src/shared/logger.ts`: logging.
- `backend/src/shared/runner.ts`: async job wrapper.

## Known Gaps (Current Phase)

- Zalo command handlers are not fully implemented.
- Scheduler jobs are still scaffold-level.
- NocoDB datasource bootstrap via API is still unstable; use UI path.
- Production deployment workflow is not finalized in this branch.

## AI Customization Files

- Canonical AI contract: `AGENTS.md`
- Workspace instructions: `.github/copilot-instructions.md`
- Backend coding skill: `.github/skills/ts-backend-dev/SKILL.md`
- Docs maintenance agent: `.github/agents/project-docs-maintainer.agent.md`

## Command Maintenance Rule

When command behavior changes, update in this order:

1. source files (`Makefile`, `docker-compose.dev.yml`, `backend/package.json`),
2. this `README.md`,
3. then `AGENTS.md` if assumptions changed.
