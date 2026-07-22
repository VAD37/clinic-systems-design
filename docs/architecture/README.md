# docs/architecture/

> Status: CURRENT — verified 2026-07-21.

**Current-state** architecture reference:

- [`overview.md`](overview.md) — containers, the real cron jobs, watchdog layers,
  typed data-flow diagrams, load-bearing invariants. This replaced the retired
  `docs/dev/architecture.md` (deleted 2026-07-21; its cron table was fiction).
- [`security.md`](security.md) — current attack surface (NocoDB/MinIO/backend-api
  exposure), controls already enforced, secrets/rotation mechanics, PII surfaces, and
  the out-of-repo hardening an operator must still do. Grounds must-fix M7 + M4.

Not to be confused with `docs/design/` — that tree is **target-state** design, never
current state.
