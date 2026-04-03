---
name: coding-standards
description: Non-negotiable rules, TypeScript standards, and TDD mandate for all backend development in clinic-backend.
---

# Coding Standards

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

### Level 1 — Unit tests (fast, no infra)

Required for:
- Every function in `parse-utils.ts`
- Every `toDbInsert()` or transform function
- Command dispatch logic in `webhook.ts`
- Any pure function with branching logic or edge cases

**How:**
- Use vitest: `npm install -D vitest`, add `"test": "vitest run"` to `backend/package.json`
- Files: `__tests__/{module}.test.ts` next to the source file
- Run: `npm test` from `backend/`

**Pattern:** Write a failing test → write the minimum implementation → confirm it passes.
Even two or three test cases (happy path + null/empty + bad input) beats no test at all.

### Level 2 — Integration tests (requires live infra)

Required for:
- Any new scraper function (browser + live session)
- Any DB upsert function (Postgres)
- Any MinIO upload function

**How:**
- Create `integration/run-{name}-test.ts` + `integration/{name}.expected.ts`
- `.expected.ts` files use `Partial<T>` typed against `shared/schema.ts` types — compile error if a field is renamed
- Test runner logs `PASS ✓` / `FAIL ✗` per field; exits 1 on failure

**Escalation rule:** If a scraper change breaks an `.expected.ts` assertion, investigate the site change before updating expected values. Expected values are ground truth.

### What not to do

- Do not skip tests because "it's just a small change" — small changes to parse-utils break migrations silently.
- Do not use `.json` files for expected values — TypeScript files catch renames at compile time.
- Do not write integration tests for pure functions — they are slower and hide the real contract.
