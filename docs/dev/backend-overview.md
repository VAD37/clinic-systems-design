# Backend Developer Reference

Quick reference for developers and AI agents working on the backend service.
For project purpose and rules, see `/AGENTS.md` first.

---

## Running Locally

```bash
cp .env.example .env        # fill in DB_PASSWORD and VIETMIS creds
make dev                    # starts postgres + redis + backend (hot reload)
make logs                   # tail backend logs
make down                   # stop everything
```

Backend runs at `http://localhost:3000`.
Health check: `GET /localhost:3000/health`

---

## Adding a New Service

1. Create `backend/src/services/<name>/` folder
2. Export an async function from `index.ts` in that folder
3. Wrap calls to it with `runService("name", fn)` from `shared/runner.ts`
4. If triggered from Zalo, register a command in `services/zalo/webhook.ts` COMMANDS map
5. If scheduled, register in `services/cron/scheduler.ts`

---

## Adding a New Env Var

1. Add to `backend/src/shared/config.ts` under the relevant group
2. Add to `/.env.example` with description
3. Never read `process.env.X` directly outside `config.ts`

---

## Logging

```typescript
import { logger } from "../../shared/logger";

logger.info("my-service", "doing something", { optional: "meta" });
logger.error("my-service", "it broke", { error: err.message });
```

Logs go to:
- `backend/logs/app.log` (always)
- Console (always)
- DB (when wired up via `setDbLogger()` — not yet implemented)

---

## Crawler Workflow

vietmis.vn is server-rendered — Playwright required.

```bash
# Step 1: discover which XHR calls carry the data you want
make crawl-debug
# Watch terminal output — look for /api/* calls loading table data

# Step 2: update API_PATTERN in services/crawler/index.ts

# Step 3: run export
make crawl-export
# → backend/exports/export-<timestamp>.xlsx
```

Session is saved to `.vietmis-session.json` after first login (gitignored).
On subsequent runs, cookies are restored — login only happens if session expired.

Set `CRAWLER_HEADLESS=false` in `.env` to see the browser window during debugging.

---

## Docker Build Targets

| Target                 | Entrypoint               | Use case                       | Has Chromium |
|------------------------|--------------------------|--------------------------------|--------------|
| `dev`                  | `src/index.ts`           | Local backend dev (hot reload) | No           |
| `dev-crawler`          | `src/services/crawler`   | Local crawler dev              | Yes          |
| `production`           | `dist/index.js`          | Full server (webhook + cron)   | No           |
| `production-zalo`      | `dist/index-zalo.js`     | Zalo webhook only              | No           |
| `production-scheduler` | `dist/index-scheduler.js`| Cron scheduler only            | No           |
| `production-crawler`   | `dist/services/crawler`  | Crawler migration jobs         | Yes          |

Build a specific target:
```bash
docker build --target production-zalo -t clinic-backend-zalo ./backend
```

---

## Production Deployment (RPI4)

See `docker-compose.prod.yml` for the full stack. Quick reference:

```bash
cp .env.example.prod .env.production   # fill in all values
make prod-setup                        # first time only
make prod-deploy                       # after code changes (rebuilds backend containers)
make prod-logs SVC=backend-zalo        # tail a specific service
```

### Services & subdomains (vad37.com)

| URL | Service | Auth |
|---|---|---|
| `pk.vad37.com` | NocoDB | Authentik (admins + staff) |
| `pks3.vad37.com` | MinIO console | Authentik (admins + staff) |
| `pkobj.vad37.com` | MinIO S3 API | Authentik (admins + staff) |
| `pkz7r.vad37.com` | Zalo webhook | Public (Zalo OA server calls this) |
| `pkoauth.vad37.com` | Authentik | Public (OIDC provider) |
| `pklogin.vad37.com` | OIDC callback | Public (traefik-forward-auth) |

Note: flat subdomains required — Cloudflare Tunnel does not support 3-level subdomains (e.g. `pk.s3.domain.com`).

### Access groups (Authentik)

| Group | Access | How assigned |
|---|---|---|
| `admins` | Everything | Manual via Authentik UI |
| `staff` | NocoDB + MinIO | Auto on first Google login |

New Google users are automatically placed in `staff` via the blueprint enrollment flow.
To promote to `admins`: Authentik Admin UI → Directory → Groups → admins → Add user.

### Adding a new env var for production

1. Add to `backend/src/shared/config.ts`
2. Add to `.env.example.prod` with description
3. Add to the relevant service's `environment:` block in `docker-compose.prod.yml`
   (or rely on `env_file: .env.production` if the var name matches exactly)

---

## Production Deploy Quick Reference

```bash
make prod-setup          # first time: init DB + bring up full stack
make prod-blueprint      # apply Authentik OIDC config (run once after stack is up)
make prod-noco-bootstrap # register clinic DB in NocoDB
make prod-deploy         # after code changes: rebuild + restart backend containers
make prod-blueprint      # fix broken OIDC app (safe to re-run)
```

See [README.md](../../README.md) for full step-by-step production deployment guide.
