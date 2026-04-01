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

## Production Services

| Service | Subdomain | Auth | Login credentials |
|---|---|---|---|
| NocoDB | `pk.DOMAIN` | NocoDB login | `ADMIN_USER` / `ADMIN_PASSWORD` |
| MinIO console | `pkobj.DOMAIN` | MinIO login | `ADMIN_USER` / `ADMIN_PASSWORD` |
| MinIO S3 API | `pks3.DOMAIN` | MinIO login | same as console |
| Uptime Kuma | `pkmon.DOMAIN` | Kuma login | set `ADMIN_USER` / `ADMIN_PASSWORD` on first boot |
| Authentik | `pkoauth.DOMAIN` | Authentik login | `ADMIN_USER` / `ADMIN_PASSWORD` (kept for future OIDC) |
| OIDC callback | `pklogin.DOMAIN` | — | currently unused |
| Zalo webhook | `pkz7r.DOMAIN` | public | Zalo OA server POSTs here |
| Traefik dashboard | SSH tunnel only | basic auth | `TRAEFIK_DASHBOARD_AUTH` |

Each service handles its own authentication. `ADMIN_USER` and `ADMIN_PASSWORD`
(from `.env.production`) are shared across NocoDB, Authentik, MinIO, and Uptime Kuma.
Authentik is retained for future OIDC use but no service currently uses its middleware.

---

## Production Stack

```
Internet → Cloudflare edge (HTTPS)
         → Cloudflare Tunnel (cloudflared, dials out — no inbound ports needed)
         → Traefik :80 (routes by Host header)
         → service container
```

TLS terminates at Cloudflare. All internal traffic is plain HTTP.

### Containers

| Container | Image | Role |
|---|---|---|
| `clinic_db_prod` | postgres:16 | Primary database (clinic, noco, authentik schemas) |
| `clinic_redis` | redis:7 | Session/cache store for Authentik |
| `clinic_authentik_server` | goauthentik/server | OIDC provider web server (future use) |
| `clinic_authentik_worker` | goauthentik/server | Background jobs — blueprint apply, emails |
| `clinic_forward_auth` | thomseddon/traefik-forward-auth | OIDC middleware (future use — currently no router uses it) |
| `clinic_nocodb_prod` | nocodb/nocodb | Data grid UI — own login |
| `clinic_minio_prod` | minio/minio | Object storage — own login |
| `clinic_uptime_kuma` | louislam/uptime-kuma | Health monitoring dashboard — own login |
| `clinic_traefik` | traefik:v3 | Reverse proxy — routes by Host header, reads Docker labels |
| `clinic_cloudflared` | cloudflare/cloudflared | Tunnel agent — dials out to Cloudflare edge |
| `clinic_backend_zalo` | (local build) | Zalo inbound webhook server |
| `clinic_backend_scheduler` | (local build) | Cron jobs + crawler |

---

## Prerequisites

| Tool | Notes |
|---|---|
| Linux (amd64 or arm64) | Native Linux required — Docker socket mounting does not work on Docker Desktop for Windows |
| Docker + Docker Compose v2 | `curl -fsSL https://get.docker.com \| sh` then `sudo usermod -aG docker $USER` |
| Git | To pull the repo |
| Cloudflare account | Free tier is enough — you need a domain managed by Cloudflare |

---

## Cloudflare Tunnel Setup

Do this once before first deploy.

1. Go to **Cloudflare Zero Trust → Networks → Tunnels → Create a tunnel**
2. Choose **Cloudflared** connector, name it anything (e.g. `clinic`)
3. Copy the tunnel token from the install command shown — paste it into `.env.production` as `CF_TUNNEL_TOKEN`
4. In the tunnel's **Public Hostnames** tab, add one entry per service:

| Subdomain | Domain | Service URL | Auth |
|---|---|---|---|
| `pk` | `yourdomain.com` | `http://traefik:80` | NocoDB login |
| `pks3` | `yourdomain.com` | `http://traefik:80` | MinIO login |
| `pkobj` | `yourdomain.com` | `http://traefik:80` | MinIO login |
| `pkmon` | `yourdomain.com` | `http://traefik:80` | Kuma login |
| `pkoauth` | `yourdomain.com` | `http://traefik:80` | Authentik login |
| `pklogin` | `yourdomain.com` | `http://traefik:80` | (unused) |
| `pkz7r` | `yourdomain.com` | `http://traefik:80` | public |

All entries point to `http://traefik:80`. Traefik reads the Host header and routes to the correct container.

> Cloudflare Tunnel does not support 3-level subdomains (e.g. `pk.s3.domain.com`) — use flat names like `pks3`.

---

## First-Time Production Deploy

### 1. Clone and configure

```bash
git clone <repo> && cd clinic-backend
cp .env.example.prod .env.production
```

Edit `.env.production` and fill in every value. Values that must be pre-generated:

```bash
# AUTHENTIK_SECRET_KEY
openssl rand -hex 32

# OIDC_CLIENT_ID (any UUID — must match what the blueprint will create)
python3 -c "import uuid; print(uuid.uuid4())"

# OIDC_CLIENT_SECRET
openssl rand -hex 32

# FORWARD_AUTH_SECRET
openssl rand -hex 32

# NC_AUTH_JWT_SECRET
openssl rand -hex 32

# TRAEFIK_DASHBOARD_AUTH (replace $ with $$ in the output)
htpasswd -nb admin yourpassword
# example output: admin:$apr1$xyz$abc → store as admin:$$apr1$$xyz$$abc
```

`ADMIN_USER` + `ADMIN_PASSWORD` are shared across NocoDB, Authentik, MinIO, and Uptime Kuma.
Postgres uses separate `DB_USER` / `DB_PASSWORD`.

### 2. Start the stack

```bash
make prod-setup
```

What `prod-setup` does:
1. `npm install` — installs backend Node dependencies
2. `docker compose up -d db` — starts Postgres only
3. `npm run db:init` — creates the `clinic` schema tables (patients, prescriptions, workflows, etc.)
4. `docker compose up -d` — starts all containers (Authentik, NocoDB, MinIO, Traefik, cloudflared, backends)

### 3. Apply the Authentik OIDC blueprint (optional — for future OIDC use)

Wait ~30 seconds for the Authentik worker to finish its migrations, then:

```bash
make prod-blueprint
```

What `prod-blueprint` does:
1. `ak apply_blueprint /blueprints/custom/clinic.yaml` — creates inside Authentik:
   - Group: `admins`
   - OAuth2/OpenID provider with `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` from env
   - Application `clinic` with admin-only access policy
2. Restarts `traefik-forward-auth` so it picks up the new OIDC discovery endpoint

No service currently uses the OIDC middleware. This step prepares Authentik for future use.

> Safe to re-run at any time — all blueprint entries are idempotent (`state: present`).

### 4. Bootstrap NocoDB

```bash
make prod-noco-bootstrap
```

Registers the `clinic` Postgres database as a data source inside NocoDB and creates the base. Runs inside a one-off container on the production network so it reaches `db` and `nocodb` by Docker service name.

### 5. Set up Uptime Kuma (first boot)

1. Open `https://pkmon.DOMAIN` in a browser
2. Create the admin account using the same `ADMIN_USER` (email) and `ADMIN_PASSWORD` from `.env.production`
3. Configure monitors + email alerts in the UI

> Uptime Kuma does NOT support env-based admin setup — this must be done manually once.

### 6. Run the initial patient migration (optional)

```bash
make prod-migrate
```

Runs the full Playwright crawler in a temporary container — scrapes all patients and prescriptions from vietmis.vn and writes them to Postgres + MinIO. Takes a long time. Requires `VIETMIS_USER` and `VIETMIS_PASS`.

---

## Daily Production Operations

```bash
make prod-up               # start stack
make prod-down             # stop stack (keeps volumes)
make prod-logs             # tail all logs
make prod-logs SVC=traefik # tail one service
make prod-deploy           # rebuild + restart backend containers after code change
make prod-restart-auth     # restart Authentik + forward-auth (after OIDC secret rotation)
make prod-blueprint        # re-apply Authentik blueprint (fix broken OIDC app)
make prod-clean            # DESTRUCTIVE: removes all containers and volumes
```

### Traefik dashboard

Not publicly exposed. Access via SSH port-forward:

```bash
ssh -L 8080:localhost:8080 user@your-server
# then open http://localhost:8080/dashboard/
```

### Manually create missing databases

If Postgres was not fully fresh on first boot and `noco`/`authentik` databases are missing:

```bash
make prod-db-create
```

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

### Production make targets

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
| [.env.example](.env.example) | Dev env var definitions |
| [.env.example.prod](.env.example.prod) | Production env var definitions |
| [infra/db/init-prod-dbs.sql](infra/db/init-prod-dbs.sql) | Creates `noco` + `authentik` databases on first Postgres boot |
| [infra/authentik/blueprints/clinic.yaml](infra/authentik/blueprints/clinic.yaml) | Authentik OIDC setup — groups, Google login, OAuth2 provider |
| [backend/src/index-zalo.ts](backend/src/index-zalo.ts) | Zalo webhook server entrypoint |
| [backend/src/index-scheduler.ts](backend/src/index-scheduler.ts) | Scheduler + crawler entrypoint |
| [backend/src/shared/schema.ts](backend/src/shared/schema.ts) | Single source of truth for all types |
| [backend/src/shared/config.ts](backend/src/shared/config.ts) | Centralized env access |
| [backend/src/services/vietmis-crawler/](backend/src/services/vietmis-crawler/) | Playwright scraper — HTML → typed structs |
| [backend/src/services/crawler/](backend/src/services/crawler/) | Migration + refresh orchestrator |
| [backend/src/services/db-sync/](backend/src/services/db-sync/) | Typed structs → SQL |
| [backend/src/services/zalo/](backend/src/services/zalo/) | Zalo inbound webhook |
| [backend/src/services/scheduler/](backend/src/services/scheduler/) | Cron job triggers |
| [backend/src/services/workflows/](backend/src/services/workflows/) | Patient workflow runners |
| [docs/clinic/](docs/clinic/) | Clinic info, FAQs |
| [docs/dev/](docs/dev/) | Dev workflows, architecture notes |

---

## Command Maintenance Rule

When command behavior changes, update in this order:

1. [Makefile](Makefile), [docker-compose.dev.yml](docker-compose.dev.yml), [docker-compose.prod.yml](docker-compose.prod.yml), [backend/package.json](backend/package.json)
2. [README.md](README.md)
3. [AGENTS.md](AGENTS.md) only if AI behavior assumptions changed
