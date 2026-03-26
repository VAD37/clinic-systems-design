# AGENTS.md

This is the canonical AI operating contract for this repository.

## Read Order

1. `AGENTS.md` (this file)
2. `.github/copilot-instructions.md`
3. `.github/skills/ts-backend-dev/SKILL.md` for coding tasks in this repo
4. `README.md` for human onboarding and command matrix

## Project Purpose

Backend system for a small Vietnamese musculoskeletal clinic (Phong Kham Co Xuong Khop).
Patients contact via Zalo. Nurses manage workflows. The system supports crawler-based data collection,
backend services, and future reminders/automation.

## Current Phase

Phase 2 (active): backend foundations + crawler development.

- Stage 1 docs are archived under `docs/archive/`
- Current runnable local stack: Postgres + NocoDB via `docker-compose.dev.yml`
- Backend server and crawler run from local Node scripts in `backend/`

## Repository Map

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
|  |- skills/ts-backend-dev/SKILL.md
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
|  |- agents/   (research/archive notes, not canonical runbook)
```

## Non-Negotiable Rules

1. Keep env var access centralized in `backend/src/shared/config.ts`.
2. Keep shared contracts in `backend/src/shared/schema.ts`.
3. Use `backend/src/shared/logger.ts` for service logging.
4. Use `backend/src/shared/runner.ts` for async service wrappers where applicable.
5. No medical advice automation.

## Current Service Status

- `backend/src/services/crawler/`: active and used for site exploration/scraping.
- `backend/src/services/zalo/webhook.ts`: endpoint scaffold exists; command handlers are still partial.
- `backend/src/services/cron/scheduler.ts`: scaffold exists; production jobs are not finalized.

## Source Of Truth For Commands

Use these files first when updating docs:

1. `Makefile`
2. `docker-compose.dev.yml`
3. `backend/package.json`

Sync order when commands change:

1. update source files,
2. update `README.md`,
3. then update `AGENTS.md` if behavior assumptions changed.

## Where Older Agent Notes Live

- `docs/agents/` stores findings, feedback, and archived guidance.
- Canonical active customization now lives in `.github/`.

## Clinic Quick Reference

| Field | Value |
|---|---|
| Name | Phong Kham Co Xuong Khop |
| Address | 907/9 Tran Hung Dao, Q5, TP.HCM |
| Hotline | 0968945045 |
| Zalo OA | https://zalo.me/0968945045 |
| Clinic docs | `docs/clinic/faq.md` |
