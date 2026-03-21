# Clinic Backend

Backend system for **Phòng Khám Cơ Xương Khớp** (Musculoskeletal & Spine Clinic, Q5 HCMC).
Phased build: crawler → data pipeline → Zalo integration → cron reminders → AI assistant.

---

## Prerequisites

| Tool | Version | Purpose |
|------|---------|---------|
| Docker Desktop | latest | Runs Postgres + NocoDB |
| Node.js | 22+ | Runs backend scripts locally |
| npm | 10+ | Package manager |

---

## First-time setup

**1. Copy and fill environment variables**

```bash
cp .env.example .env
# Edit .env — fill in: DB_PASSWORD, ADMIN_PASSWORD, NC_AUTH_JWT_SECRET
# VIETMIS_USER and VIETMIS_PASS required to run the crawler/scout
```

**2. Install backend dependencies**

```bash
cd backend && npm install
```

**3. Start Postgres + NocoDB**

```bash
make dev
# or: docker compose -f docker-compose.dev.yml up -d
# Postgres → localhost:5432
# NocoDB  → http://localhost:8010
```

**4. Initialize the database**

```bash
make db-init
# Creates clinic_config table + seeds 4 rows.
# Console output lists all tables and seed values — verify here.
```

**5. Register clinic DB in NocoDB** *(one time only)*

> **Note:** NocoDB API for datasource registration is still unstable in v0.301.
> Use the UI for now: open http://localhost:8010 → log in → Bases → New Base → Connect to existing database → Postgres → fill in credentials from .env.

**6. Run the website scout** *(optional, requires VIETMIS_USER/PASS)*

```bash
make scout
# Opens a real browser and explores https://clinic.vietmis.vn
# Writes docs/agents/vietmis-site-findings.md + screenshots
```

---

## Daily dev workflow

```bash
make dev          # start Postgres + NocoDB (detached)
make logs         # tail backend logs
make down         # stop everything
```

---

## Project layout

```
/
├── AGENTS.md                   ← AI agent rules + project map (read this first)
├── Makefile                    ← all common commands
├── docker-compose.dev.yml      ← Postgres + NocoDB (local dev)
├── .env.example                ← all env vars documented
├── backend/
│   ├── package.json
│   └── src/
│       ├── db/
│       │   ├── schema.sql      ← primary schema (minimal — grows with crawler)
│       │   ├── init.ts         ← npm run db:init
│       │   ├── client.ts       ← shared pg.Pool
│       │   └── noco-bootstrap.ts ← (WIP) NocoDB API setup
│       ├── shared/
│       │   ├── config.ts       ← all env vars consumed here
│       │   ├── logger.ts       ← file + console logger
│       │   └── runner.ts       ← runService() wrapper
│       └── services/
│           ├── crawler/        ← Playwright crawler for vietmis.vn
│           ├── zalo/           ← Zalo OA webhook (stub)
│           └── cron/           ← cron scheduler (stub)
├── docs/
│   ├── clinic/                 ← clinic info, FAQs, templates
│   └── agents/                 ← AI findings, screenshots, specs
└── infra/db/init.sql           ← OUTDATED — use backend/src/db/schema.sql
```

---

## Backend npm scripts

```bash
npm run db:init          # create schema + print verification
npm run noco:bootstrap   # (WIP) register clinic DB in NocoDB via API
npm run crawler -- --action=scout              # explore vietmis.vn
npm run crawler -- --action=snapshot-activities
npm run crawler -- --action=debug
```

---

## Build phases

| Phase | Status | Description |
|-------|--------|-------------|
| A | 🔨 active | DB init + Playwright scout → understand vietmis.vn structure |
| B | pending | Crawler + data pipeline → extract patients, activities → Postgres |
| C | pending | Zalo integration → user matching, chat commands |
| D | pending | Cron + reminders → appointment notifications |
| E | pending | AI chatbot → medicine notes, health follow-up |
