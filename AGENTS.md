---
name: clinic-backend-agent
description: AI operating contract for the clinic-backend repository — Vietnamese musculoskeletal clinic backend system.
---

# Agent

## Purpose

Backend system for Phong Kham Co Xuong Khop (Vietnamese musculoskeletal clinic).
Patients contact via Zalo. Nurses manage workflows. The system handles crawler-based data collection, cron jobs, Zalo webhook events, and automated patient reminders.

Current phase: **Phase 2** — Zalo integration + live production validation.
All Zalo work uses `clinic_test` DB until validated end-to-end.

## Core Rules

1. Env vars: centralized in `backend/src/shared/config.ts` — never read `process.env` elsewhere.
2. Types: all shared contracts in `backend/src/shared/schema.ts` — single source of truth.
3. Logging: use `backend/src/shared/logger.ts` for all service logging.
4. Job wrappers: use `backend/src/shared/runner.ts` for all async job wrappers.
5. No medical advice automation.

## Workflow

**Read `docs/` before touching any code.** Service contracts, architecture, and standards live there — not in local service folders.

| What you need | Where to find it |
|---|---|
| Service contract (role, API, file map, testing) | `docs/services/<service>.md` |
| System architecture, cron jobs, workflow state | `docs/dev/architecture.md` |
| TypeScript rules, TDD mandate | `docs/dev/standards.md` |
| Local dev setup, Docker targets | `docs/dev/backend-overview.md` |
| Production deploy guide | `docs/dev/production-deploy.md` |
| Clinic operational content | `docs/clinic/` |
| Vietmis site research (crawler reference) | `docs/research/` |

## Code Style

- Match existing TypeScript style in nearby files.
- `strict: true` is enforced — no `any` without a comment, no `as X` on external data.
- Explicit return types on all exported functions.
- Run `cd backend && npx tsc --noEmit` before committing.

## Validation

1. Type-check: `cd backend && npx tsc --noEmit`
2. Unit tests: `cd backend && npm test`
3. Integration tests: see `docs/dev/standards.md` for test commands per service

## Notes

- Service docs live in `docs/services/` — there are no AGENTS.md files in service folders.
- Clinic quick reference: 907/9 Tran Hung Dao, Q5, TP.HCM · 0968945045 · https://zalo.me/0968945045
