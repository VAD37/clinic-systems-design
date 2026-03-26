---
description: "Use when: editing TypeScript backend files, crawler services, DB schema docs, or shared types in clinic-backend."
applyTo: "backend/src/**"
---

# Backend TypeScript Rules

1. Keep all shared data contracts in `backend/src/shared/schema.ts`.
2. Never read `process.env` in service files; use `backend/src/shared/config.ts`.
3. Wrap async service entry points with `runService()` where applicable.
4. Use plain `pg` query patterns from `backend/src/db/client.ts`.
5. Keep crawler runtime isolated from other services; share types only through `shared/schema.ts`.
6. Prefer TypeScript `.expected.ts` files for crawler expected outputs.
