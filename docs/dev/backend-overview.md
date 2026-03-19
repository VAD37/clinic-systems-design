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

| Target             | Use case                          | Has Chromium |
|--------------------|-----------------------------------|--------------|
| `dev`              | Local backend dev (hot reload)    | No           |
| `dev-crawler`      | Local crawler dev                 | Yes          |
| `production`       | Deploy backend to RPi5/VPS        | No           |
| `production-crawler` | Deploy crawler to RPi5/VPS      | Yes          |

Build a specific target:
```bash
docker build --target production -t clinic-backend ./backend
```

---

## Deploying to RPi5

```bash
# First time
ssh pi@<ip> "git clone <repo> ~/clinic-backend"
scp .env pi@<ip>:~/clinic-backend/.env

# Every deploy after
make deploy RPI_HOST=pi@<ip>
# → SSHes in, git pull, docker compose up --build -d
```

RPi5 is ARM64 — all images (`postgres:16.3-alpine`, `redis:7.4-alpine`, `node:22-alpine`) have ARM64 variants, builds work natively.

---

## TODOs Before Crawler Works

- [ ] Inspect vietmis.vn login page — confirm selectors in `crawler/auth.ts` (`checkLoggedIn`, `login`)
- [ ] Run `crawl-debug` and find the API URL pattern for patient data
- [ ] Update `API_PATTERN` in `crawler/index.ts` `crawlerExportPatients`
- [ ] Implement `crawlerSearch` selectors
