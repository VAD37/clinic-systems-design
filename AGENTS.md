# AGENTS.md

This file is the first thing any AI agent should read. It describes the project purpose,
current build phase, where things live, and rules for working on this codebase.

---

## Project Purpose

Backend system for a small Vietnamese musculoskeletal clinic (Phòng Khám Cơ Xương Khớp).
Patients contact via Zalo. Nurses manage workflow. System handles reminders, data export, and automation.

---

## Current Phase: Phase 2 — Backend Service

**Status: Active development.**
Stage 1 (documentation) is complete and archived in `docs/archive/`.
Phase 2 is building the backend service: webhook server, cron scheduler, and crawler.

---

## Repo Layout

```
/
├── AGENTS.md                   ← you are here
├── README.md
├── Makefile                    ← dev and deploy shortcuts
├── docker-compose.yml          ← postgres + redis + backend + crawler services
├── .env.example                ← all env vars documented here
├── backend/                    ← TypeScript backend (see below)
├── docs/
│   ├── faq.md                  ← clinic info, URLs, hours
│   ├── chat-templates.md       ← Zalo message templates
│   ├── client-flow.md          ← patient journey
│   ├── intake-form-fields.md   ← intake form spec
│   └── archive/                ← Stage 1 docs (read-only reference)
└── resources/                  ← clinic images, assets
```

---

## Backend Service Layout

```
backend/
├── Dockerfile                  ← targets: dev, dev-crawler, builder, production, production-crawler
├── package.json
├── tsconfig.json
└── src/
    ├── index.ts                ← entry point: HTTP server + starts cron
    ├── shared/
    │   ├── config.ts           ← ALL env vars read here — never use process.env elsewhere
    │   ├── logger.ts           ← file logger + optional DB logger
    │   └── runner.ts           ← runService() — try/catch wrapper for all jobs
    └── services/
        ├── zalo/
        │   └── webhook.ts      ← Zalo OA webhook (GET verify + POST events + command dispatch)
        ├── cron/
        │   └── scheduler.ts    ← cron job scheduler (stub — jobs TBD)
        └── crawler/
            ├── index.ts        ← exported actions + CLI entry
            ├── browser.ts      ← Playwright browser singleton
            ├── auth.ts         ← vietmis login + session file cache
            ├── intercept.ts    ← XHR interceptor + debug logger
            └── export.ts       ← ExcelJS export
```

---

## Key Rules for AI Agents

1. **Config**: all env vars live in `backend/src/shared/config.ts`. Never read `process.env` directly in service files.
2. **Error handling**: all service calls must go through `runService()` from `shared/runner.ts`. Services throw — runner catches and logs.
3. **Logging**: use `logger` from `shared/logger.ts`. Writes to `backend/logs/app.log` + console. Never use `console.log` directly in service code (only in debug/CLI paths).
4. **Zalo webhook never crashes**: `webhook.ts` responds 200 immediately, dispatches async. Any failure is caught by `runService`.
5. **Crawler is a separate Docker service**: `profiles: [crawler]` — not started by default. Run with `docker compose run --rm crawler`.
6. **No medical advice automation** at any phase.

---

## Environment Variables

See `/.env.example` for all vars with descriptions. Key groups:
- `DB_*` — Postgres connection
- `REDIS_URL` — Redis
- `PORT`, `NODE_ENV` — app server
- `VIETMIS_BASE_URL`, `VIETMIS_USER`, `VIETMIS_PASS`, `VIETMIS_SESSION_FILE`, `CRAWLER_HEADLESS` — crawler

---

## Docker Services

| Service    | Image / Build target | Default? | Purpose                        |
|------------|----------------------|----------|--------------------------------|
| `db`       | postgres:16.3-alpine | yes      | Patient data, job logs         |
| `redis`    | redis:7.4-alpine     | yes      | Caching, queues (future)       |
| `backend`  | Dockerfile `dev`     | yes      | Webhook server + cron          |
| `crawler`  | Dockerfile `dev-crawler` | **no** | Playwright crawler (opt-in)  |

---

## Common Commands

```bash
make dev                              # start db + redis + backend
make crawl-debug                      # run crawler in debug/network-log mode
make crawl-export                     # export patients to Excel
make deploy RPI_HOST=pi@<ip>          # deploy to RPi5
docker compose logs -f backend        # tail logs
```

---

## Infrastructure

- **Local dev**: Docker Compose on developer machine
- **Server**: Raspberry Pi 5 (ARM64), running Docker
- **Target prod**: Hetzner VPS (Phase 3+)

---

## What Is NOT Built Yet

- Database schema / migrations
- Zalo event handlers (beyond stub)
- Cron jobs (scheduler stub only)
- Crawler selectors for vietmis.vn (need browser inspection first)
- Auth/security on webhook endpoint
- DB logging (logger hook in `shared/logger.ts` — wire up when DB schema exists)

---

## Clinic Quick Reference

| Field        | Value                                     |
|--------------|-------------------------------------------|
| Name         | Phòng Khám Cơ Xương Khớp                  |
| Address      | 907/9 Trần Hưng Đạo, Q5, TP.HCM           |
| Hotline      | 0968945045                                |
| Zalo OA      | https://zalo.me/0968945045                |
| Full clinic info | `docs/faq.md`                         |
