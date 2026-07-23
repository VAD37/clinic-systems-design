---
name: clinic-backend-agent
description: AI operating contract for the clinic-backend repository — Vietnamese musculoskeletal clinic backend system.
---

# Agent

## Purpose

Backend system for Phong Kham Co Xuong Khop (Vietnamese musculoskeletal clinic).
Patients contact via Zalo. Nurses manage workflows. The system handles crawler-based data collection, cron jobs, Zalo webhook events, automated patient reminders, and a public API for the Zalo mini app.

Current phase: **Phase 2** — Zalo integration + mini app API + live production validation.

> **Obsolete gating removed.** Production now runs live against the `clinic` DB; the old
> "all Zalo work uses `clinic_test` until validated end-to-end" rule is no longer in effect.
> `clinic_test` is now purely the integration-test DB. See CLAUDE.md "Current state — overrides
> for stale items".

## Production services

Three backend containers run in production:

| Container | Entrypoint | Role |
|---|---|---|
| `backend-api` | `index-api.ts` | Public API for Zalo mini app (clinic data + appointments) |
| `backend-scheduler` | `index-scheduler.ts` | Cron jobs + Playwright crawler |
| `backend-zalo` | `index-zalo.ts` | Zalo webhook (disabled — not yet in use) |

## API patterns (backend-api)

The public API (`index-api.ts`) uses Express with these patterns:
- **Zalo token auth** — `requireZaloAuth` middleware validates Bearer tokens against Zalo Graph API with `appsecret_proof` (HMAC-SHA256)
- **Rate limiting** — `express-rate-limit` on write endpoints (15 req / 15 min per IP)
- **Redis cache with fallback** — 5-min TTL on clinic config; degrades to Postgres if Redis unavailable
- **Separate DB pools** — read pool (5 conn) for GET, write pool (3 conn) for POST
- **Explicit input validation** — regex + length checks on request body, no external validation library

See `docs/services/backend-api.md` for full contract.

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
| System architecture, cron jobs, workflow state | `docs/architecture/overview.md` (current-state; the old `docs/dev/architecture.md` was deleted) |
| TypeScript rules, TDD mandate | `docs/dev/standards.md` |
| Local dev setup, commands | `CLAUDE.md` "Commands" section (`docs/archive/backend-overview.md` is dead) |
| Production deploy guide | `docs/operations/deploy.md` |
| Prod gotchas / "is this a bug?" | `docs/operations/troubleshooting.md` |
| Doc status index + precedence | `docs/README.md` |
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
- Clinic quick reference: 907/9 Tran Hung Dao, Phuong Cho Quan, TP.HCM · 0968945045 · https://zalo.me/0968945045
