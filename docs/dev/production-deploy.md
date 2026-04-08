---
name: production-deployment
description: First-time production deployment guide and daily operations reference for the clinic-backend Linux production stack.
---

# Production Deployment

---

## Prerequisites

| Tool | Notes |
|---|---|
| Linux (amd64 or arm64) | Native Linux required — Docker socket mounting does not work on Docker Desktop for Windows |
| Docker + Docker Compose v2 | `curl -fsSL https://get.docker.com \| sh` then `sudo usermod -aG docker $USER` |
| Git | To pull the repo |
| Cloudflare account | Free tier is enough — you need a domain managed by Cloudflare |

---

## Production stack

```
Internet → Cloudflare edge (HTTPS)
         → Cloudflare Tunnel (cloudflared, dials out — no inbound ports needed)
         → Traefik :80 (routes by Host header + path prefix)
         → service container
```

TLS terminates at Cloudflare. All internal traffic is plain HTTP.

### Containers

| Container | Image | Role |
|---|---|---|
| `clinic_db_prod` | postgres:16 | Primary database (clinic, noco schemas) |
| `clinic_redis` | redis:7 | Cache for backend-api (5-min clinic config TTL) |
| `clinic_nocodb_prod` | nocodb/nocodb | Data grid UI — own login |
| `clinic_minio_prod` | minio/minio | Object storage — own login |
| `clinic_traefik` | traefik:v3 | Reverse proxy — routes by Host header, reads Docker labels |
| `clinic_cloudflared` | cloudflare/cloudflared | Tunnel agent — dials out to Cloudflare edge |
| `clinic_backend_api` | (local build) | Public API for Zalo mini app (clinic data + appointments) |
| `clinic_backend_scheduler` | (local build) | Cron jobs + crawler |
| `clinic_backup` | (local build) | Daily Postgres backup → local rotation + Cloudflare R2 |

### Services & routes

| URL | Service | Auth |
|---|---|---|
| `pk.DOMAIN` | NocoDB | NocoDB login (`ADMIN_USER` / `ADMIN_PASSWORD`) |
| `pk.DOMAIN/miniapp/*` | Backend API | Public (Zalo mini app) — Traefik strips `/miniapp` prefix |
| `pks3.DOMAIN` | MinIO S3 API | MinIO credentials |
| Traefik dashboard | SSH tunnel only | Basic auth (`TRAEFIK_DASHBOARD_AUTH`) |

> Backend API shares the `pk.DOMAIN` hostname with NocoDB via Traefik PathPrefix routing.
> Requests to `/miniapp/*` are routed to `backend-api`; the `/miniapp` prefix is stripped
> so the backend sees `/api/v1/clinic`, `/health`, etc.

---

## Cloudflare Tunnel setup (one-time)

1. Go to **Cloudflare Zero Trust → Networks → Tunnels → Create a tunnel**
2. Choose **Cloudflared** connector, name it anything (e.g. `clinic`)
3. Copy the tunnel token from the install command shown — paste into `.env.production` as `CF_TUNNEL_TOKEN`
4. In the tunnel's **Public Hostnames** tab, add entries pointing to `http://traefik:80`:
   - `pk.DOMAIN` — NocoDB + backend API
   - `pks3.DOMAIN` — MinIO S3 API

---

## First-time production deploy

### 1. Clone and configure

```bash
git clone <repo> && cd clinic-backend
cp .env.example.prod .env.production
```

Edit `.env.production` and fill in every value. Values that must be pre-generated:

```bash
# NC_AUTH_JWT_SECRET
openssl rand -hex 32

# TRAEFIK_DASHBOARD_AUTH (replace $ with $$ in the output)
htpasswd -nb admin yourpassword
```

`ADMIN_USER` + `ADMIN_PASSWORD` are shared across NocoDB and MinIO.
Postgres uses separate `DB_USER` / `DB_PASSWORD`.

### 2. Start the stack

```bash
make prod-setup
```

What `prod-setup` does:
1. `npm install` — installs backend Node dependencies
2. `docker compose up -d db` — starts Postgres only
3. `npm run db:init` — creates the `clinic` schema tables
4. `docker compose up -d` — starts all containers

### 3. Bootstrap NocoDB

```bash
make prod-noco-bootstrap
```

Registers the `clinic` Postgres database as a data source inside NocoDB.

### 4. Run initial patient migration (optional)

```bash
make prod-migrate
```

Full Playwright crawl — scrapes all patients and prescriptions from vietmis.vn → Postgres + MinIO. Takes a long time. Requires `VIETMIS_USER` and `VIETMIS_PASS`.

---

## Daily operations

```bash
make prod-up               # start stack
make prod-down             # stop stack (keeps volumes)
make prod-logs             # tail all logs
make prod-logs SVC=traefik # tail one service
make prod-deploy           # rebuild + restart backend containers after code change
make prod-clean            # DESTRUCTIVE: removes all containers and volumes
```

### Traefik dashboard

Not publicly exposed. Access via SSH port-forward:

```bash
ssh -L 8080:localhost:8080 user@your-server
# then open http://localhost:8080/dashboard/
```

### Manually create missing databases

If Postgres was not fully fresh on first boot and `noco` database is missing:

```bash
make prod-db-create
```

---

## Adding a new env var for production

1. Add to `backend/src/shared/config.ts`
2. Add to `.env.example.prod` with description
3. Add to the relevant service's `environment:` block in `docker-compose.prod.yml`
   (or rely on `env_file: .env.production` if the var name matches exactly)
