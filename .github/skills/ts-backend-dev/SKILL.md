---
name: ts-backend-dev
description: "TypeScript monorepo backend designer for clinic-backend. Use when: adding types/DTOs, designing Postgres schema, writing crawler expected tests, adding backend services, or connecting crawler data to DB."
---

# TypeScript Monorepo Backend Designer - clinic-backend

Working directory: `d:\personal\clinic-backend`

## Core contract

Single source of truth for shared contracts: `backend/src/shared/schema.ts`.

- Crawler data types: prefix with `Crawler`.
- DB table types: mirror SQL shape and include `Insert` variants.
- Do not define DB-shaped types inside service files.

## Boundaries

1. Crawler service imports types from `shared/schema.ts`, never backend runtime modules.
2. Backend service imports types from `shared/schema.ts`, never crawler runtime modules.
3. Keep transform functions (crawler -> DB insert) in the producing service file.

## DB workflow

1. Define type in `backend/src/shared/schema.ts`.
2. Define `Insert` type via `Omit<...>`.
3. Add SQL DDL in `backend/src/db/schema.sql`.
4. Run `cd backend && npm run db:init`.
5. Add typed verification tests.

## Crawler test convention

Use `.expected.ts` files, not `.json`, for expected values.

## Command quick reference

- Type-check: `cd backend && npx tsc --noEmit`
- Init DB: `cd backend && npm run db:init`
- Start local dev loop: `cd backend && npm run dev` (tsx watch; the LAN debug stack alternative is `make dev-up` via `docker-compose.dev.yml`)
- Crawler debug: `cd backend && npm run crawler -- --action=debug`
