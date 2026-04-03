# Clinic Backend

Backend system for Phong Kham Co Xuong Khop (Musculoskeletal and Spine Clinic, Q5 HCMC).

---

## Current Status (2026-04)

### Done
- Core backend services complete (crawler, db-sync, scheduler, workflows scaffold)
- Production deployment tested live on Linux (Cloudflare Tunnel + Traefik + all containers)
- Daily/hourly cron jobs deployed — awaiting live production testing over real time window

### In Progress: Zalo Integration
Main focus. Work order:
1. Test message send (manual, against `clinic_test` DB)
2. API + webhook end-to-end test (Zalo OA verification + inbound event)
3. ZBS template send test
4. Full Zalo ↔ DB integration (all paths use `clinic_test` DB until validated)

### Blocked / Delayed
- RPI4 self-hosting: waiting on hardware parts — Linux VM deployment is stand-in until then

---

## Local Dev Setup

Uses a lightweight stack (Postgres + NocoDB only). No Authentik, Traefik, or MinIO.

### Prerequisites

| Tool | Version |
|---|---|
| Docker Desktop | latest |
| Node.js | 22+ |
| npm | 10+ |

### First-time setup

```bash
cp .env.example .env       # fill in DB_PASSWORD, ADMIN_USER, ADMIN_PASSWORD, NC_AUTH_JWT_SECRET
make setup                 # installs deps, starts containers, inits DB schema, bootstraps NocoDB
```

`make setup` runs: `npm install` → `docker compose up -d` → `db:init` → `db:init:test` → `noco:bootstrap`

Verify at http://localhost:8010 — bases `Main` and `Test` should exist.

### Daily dev workflow

```bash
make dev      # start Postgres + NocoDB
make logs     # tail compose logs
make down     # stop
```

Backend service and crawler run locally from `backend/` scripts:

```bash
cd backend
npm run dev              # watch mode — Express server + scheduler
npm run crawler -- --action=<action>
```

---

## Command Matrix

### Dev make targets

```bash
make setup
make dev
make down
make logs
make db-init
make noco-bootstrap
make scout
make crawl-debug
make crawl-patients-300
make crawl-prescriptions-500
make clean
```

### Production make targets

See [docs/dev/production-deploy.md](docs/dev/production-deploy.md) for the full production guide.

```bash
make prod-setup
make prod-blueprint
make prod-migrate
make prod-up
make prod-down
make prod-logs [SVC=<name>]
make prod-db-init
make prod-db-create
make prod-deploy
make prod-restart-auth
make prod-noco-bootstrap
make prod-clean
```

### Backend npm scripts

```bash
cd backend
npm run dev
npm run build
npm run start
npm run db:init
npm run db:init:test
npm run noco:bootstrap
npm run crawler -- --action=<action>
```

### Crawler actions

```bash
npm run crawler -- --action=scout
npm run crawler -- --action=debug
npm run crawler -- --action=scrape-patient-details --limit=300
npm run crawler -- --action=scrape-presc-details --discover=html --limit=500
npm run crawler -- --action=migrate-patients [--limit=N]
npm run crawler -- --action=migrate-prescriptions [--limit=N] [--concurrency=N]
npm run crawler -- --action=refresh-patients [--days=N]
```

### Integration tests

```bash
cd backend
npm run test:infra                   # DB + MinIO reachable
npm run test:crawler:pagination      # pagination counts
npm run test:crawler:paginate-40     # collect 40 patient codes
npm run migrate:test:40              # migrate 40 patients end-to-end
```

---

## Project Structure

| Path | Purpose |
|---|---|
| [AGENTS.md](AGENTS.md) | AI operating contract |
| [Makefile](Makefile) | All `make` shortcuts — source of truth for commands |
| [docker-compose.dev.yml](docker-compose.dev.yml) | Dev stack: Postgres + NocoDB |
| [docker-compose.prod.yml](docker-compose.prod.yml) | Production stack: full services |
| [docs/services/](docs/services/) | Service contracts (role, API, file map, testing) |
| [docs/dev/](docs/dev/) | Architecture, standards, local + prod dev guides |
| [docs/clinic/](docs/clinic/) | Clinic operational content (FAQ, templates, flows) |
| [docs/research/](docs/research/) | Vietmis site research and findings |

---

## Command Maintenance Rule

When command behavior changes, update in this order:

1. [Makefile](Makefile), [docker-compose.dev.yml](docker-compose.dev.yml), [docker-compose.prod.yml](docker-compose.prod.yml), [backend/package.json](backend/package.json)
2. [README.md](README.md)
3. [AGENTS.md](AGENTS.md) only if AI behavior assumptions changed
