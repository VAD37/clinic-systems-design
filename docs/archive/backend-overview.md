---
name: backend-developer-overview
description: Quick reference for local backend development — running services, adding new services, env vars, logging, and Docker build targets.
---

# Backend Developer Overview

> Status: ARCHIVE — the commands herein are dead; see `CLAUDE.md` "Commands" section.

**Tombstone (2026-07-21):** archived because most of this file is fiction against the
current repo: the `make dev` / `make logs` / `make down` / `make crawl-*` targets no longer
exist (the Makefile is infra-only), there is no dev compose stack, the `.env` flow changed
(`.env.dev` / `.env.production`, no plain `.env`), and `setDbLogger` "not yet implemented"
is outdated. For anything this file used to answer, use `CLAUDE.md` (Commands, Architecture
map) and `docs/operations/deploy.md`. Kept only as a historical record of the Docker build
targets table.

---

## Running Locally

```bash
cp .env.example .env        # fill in DB_PASSWORD and VIETMIS creds
make dev                    # starts postgres + NocoDB (hot reload)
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
5. If scheduled, register in `services/scheduler/scheduler.ts`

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

| Target | Entrypoint | Base image | Use case | Has Chromium |
|---|---|---|---|---|
| `dev` | `src/index.ts` | node:22-alpine | Local backend dev (hot reload) | No |
| `dev-crawler` | `src/services/crawler` | node:22-alpine | Local crawler dev | Yes |
| `production` | `dist/index.js` | node:22-alpine | Full server — webhook + cron (unused) | No |
| `production-api` | `dist/index-api.js` | node:22-alpine | Public API for Zalo mini app | No |
| `production-zalo` | `dist/index-zalo.js` | node:22-alpine | Zalo webhook only | No |
| `production-scheduler` | `dist/index-scheduler.js` | node:22-bookworm-slim | Cron + crawler jobs | Yes |
| `production-crawler` | `dist/services/crawler` | node:22-bookworm-slim | Crawler migration jobs | Yes |

> **Note:** Playwright's prebuilt Chromium requires glibc, so `production-scheduler` and `production-crawler` use Debian (bookworm-slim) instead of Alpine (musl).

Build a specific target:
```bash
docker build --target production-zalo -t clinic-backend-zalo ./backend
```
