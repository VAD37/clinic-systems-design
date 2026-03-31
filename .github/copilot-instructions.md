---
description: "Workspace instructions for clinic-backend. Use when updating backend code, runbooks, AGENTS.md, README.md, crawler docs, or project architecture notes."
---

# Clinic Backend Workspace Instructions

Read in this order:
1. `AGENTS.md`
2. `README.md`
3. `.github/skills/ts-backend-dev/SKILL.md` for coding work in this repo

## Hard rules

1. All environment variables are read in `backend/src/shared/config.ts`.
2. Keep type contracts in `backend/src/shared/schema.ts`.
3. Use `runService()` from `backend/src/shared/runner.ts` for async job flows.
4. Use `logger` from `backend/src/shared/logger.ts` in service code.
5. Do not document commands that are not implemented in `Makefile` or `backend/package.json`.

## Documentation ownership

- `AGENTS.md`: AI operating contract for this repository.
- `README.md`: human onboarding + command matrix.
- `docs/agents/`: research artifacts and archived notes, not canonical runbook rules.

## Source-of-truth for commands

- `Makefile`
- `docker-compose.dev.yml`
- `docker-compose.prod.yml`
- `backend/package.json`

If command behavior changes, update source first, then sync `README.md`, then sync `AGENTS.md`.
