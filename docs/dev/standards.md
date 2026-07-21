---
name: coding-standards
description: Non-negotiable rules, TypeScript standards, and TDD mandate for all backend development in clinic-backend.
---

# Coding Standards

> Status: CURRENT — verified 2026-07-21 (testing section rewritten to match `backend/vitest.config.ts`)

---

## Non-negotiable rules

1. Keep env var access centralized in `backend/src/shared/config.ts` — never read `process.env` elsewhere.
2. Keep shared type contracts in `backend/src/shared/schema.ts` — single source of truth.
3. Use `backend/src/shared/logger.ts` for all service logging.
4. Use `backend/src/shared/runner.ts` for async job wrappers.
5. No medical advice automation.

---

## TypeScript standards

`backend/tsconfig.json` enforces `"strict": true`. Additionally:

| Rule | Detail |
|---|---|
| No `any` without a comment | Explain why the type is unknowable |
| No `as X` on external data | DOM, API responses, Zalo events — parse explicitly, return `null` on failure |
| `unknown` over `any` | For untyped external data: Zalo events, DB JSONB, `page.evaluate` results |
| Explicit return types | On all exported functions |
| `Partial<T>` in expected files | Never use raw object literals in `.expected.ts` without a type annotation |
| Type-check before commit | `cd backend && npx tsc --noEmit` |

---

## TDD mandate

**Write tests before or alongside implementation — never after.**

Two levels of tests are required:

### How tests are organized — named vitest projects

All tests run under **vitest** with named projects defined in `backend/vitest.config.ts`.
Test files live under `backend/tests/`, NOT next to the source:

| Project | Include path | Infra | Command |
|---|---|---|---|
| `unit` | `tests/unit/**/*.test.ts` | none | `npm test` (default) / `npm run test:watch` |
| `integration` | `tests/integration/**/*.test.ts` | Postgres (`clinic_test`) | `npm run test:integration` |
| `workflows` | `tests/integration/workflows/**/*.test.ts` | Postgres (`clinic_test`) | `npm run test:workflows` |
| `crawler` | `tests/crawler/**/*.test.ts` | Postgres + browser; 120 s timeout | `npm run test:crawler` |
| `zalo` | `tests/zalo/**/*.test.ts` | Zalo creds; 30 s timeout | `npm run test:zalo` |

- `integration`, `workflows`, and `crawler` share a global setup —
  `tests/setup/setup-db.ts` — which requires Postgres reachable and runs files
  sequentially in a **single fork** (shared `clinic_test` DB).
- `clinic_test` schema is initialized by `npm run db:init` with `DB_NAME=clinic_test`;
  test scripts set this via `cross-env`. Seed data uses `BN99…` / `DT99…` codes — never
  collides with real vietmis data.
- Single file: `npx vitest run --project=unit path/to/file.test.ts`.
- `npm run test:all` = unit + integration + workflows + crawler.

### Level 1 — Unit tests (project `unit`, fast, no infra)

Required for:
- Every function in `parse-utils.ts`
- Every `toDbInsert()` or transform function
- Any pure function with branching logic or edge cases

**Pattern:** Write a failing test → write the minimum implementation → confirm it passes.
Even two or three test cases (happy path + null/empty + bad input) beats no test at all.

### Level 2 — Integration tests (projects `integration` / `workflows` / `crawler`)

Required for:
- Any new scraper function (browser + live session) → project `crawler`
- Any DB upsert function (Postgres) → project `integration`
- Any MinIO upload function → project `integration`

**Crawler expected-value convention (still current):** crawler tests assert against
`*.expected.ts` fixture files typed as `Partial<T>` against `shared/schema.ts` types —
a compile error catches renames. If a scraper change breaks an `.expected.ts` assertion,
investigate the site change before updating expected values. Expected values are ground
truth.

### What not to do

- Do not skip tests because "it's just a small change" — small changes to parse-utils break migrations silently.
- Do not use `.json` files for expected values — TypeScript files catch renames at compile time.
- Do not write integration tests for pure functions — they are slower and hide the real contract.
- Do not resurrect the old standalone `integration/run-{name}-test.ts` runner pattern —
  it predates vitest and is gone; new tests go in the vitest projects above.
