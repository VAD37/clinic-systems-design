---
name: must-fix-register
description: Tracked register of all 2026-07-21 review findings — gap-list reality checks, ranked design flaws, and missing documentation dimensions — each with severity and the roadmap phase that owns the fix.
---

# Must-Fix Register

> Status: CURRENT — register created 2026-07-21 from the resilience review. Update rows in place as fixes land; never delete a row (strike it through with the fixing commit/PR).

Companion to [`audit.md`](audit.md) (file:line defect register, OBS-*/DEL-*/DATA-*/ERR-*/CRAWL-* IDs)
and the resilience-upgrade roadmap. This file is the **planning rollup**: every finding the
2026-07 review produced, with the phase that owns its fix.

**Fix-phase key:** `0A` docs truth (this PR's phase) · `1B` design corrections · `2` alerting
code · `3` ops docs · `F` outbox/reconciler · `G` hardening.

**Severity:** rows the review explicitly ranked keep that rank; unranked rows (all G and M
rows) were assigned severities when this register was created — challenge them in review,
not silently.

**Line refs** were captured at review time (2026-07-21). The status-header stamps added in
the same PR as this file shift `docs/design/*` line numbers by about +2 (more in
`platform-and-deploy.md` and `delivery-and-outbox.md`, which also got host-identity fixes).
Moved paths are cited at their new locations (`docs/operations/…`).

---

## G — gap-list reality (the operator's original fears, checked against code)

| ID | Issue | Severity | Fix phase |
|---|---|---|---|
| G1 | Health module is built (`backend/src/services/healthcheck/`) but `HEALTHCHECK_ENABLED` defaults **false** (`docker-compose.prod.yml`), and `backend-api` has no container `HEALTHCHECK` directive (scheduler has one; api does not). | high | 2 |
| G2 | Email alerting exists (`notify.ts`) but is a daily-07:00 poll only, `down`-severity only, and off by default — there is **no immediate push** on failure. | high | 2 |
| G3 | Zalo token-refresh failure surfaces up to 24 h later (next daily report), no inline alert in the `cron-zalo-token-refresh` catch path. | high | 2 |
| G4 | A zero-rows crawl is a **GREEN** run — selector drift returning an empty list passes every watchdog; no volume floor exists. (Same fear as R2.) | critical | 2 |
| G5 | vietmis login failure has no named probe — a broken login alarms (at best) as generic crawl staleness, not "login broken". | med | 2 |
| G6 | Logger is plain-text with no rotation and no JSON; `setDbLogger` exists in `shared/logger.ts` but is never wired — no severity filtering anywhere. | med | 2 / D |
| G7 | **[RESOLVED 2026-07-23 partial]** outbox shipped (`outbox_messages` + `shared/db/outbox.ts`). Types/data-flow contracts are designed (`docs/design/readme.md` §5, `data-and-contracts.md`) but still partly code-absent — no branded IDs, no LogEvent. | med | F |
| G8 | **[RESOLVED 2026-07-23]** incremental cron runs on vietmis-http, Chromium lazy-only. `services/vietmis-http/` is built + parity-verified; the incremental refresh cron now uses the HTTP client and Chromium boots lazily only. | high | 1B docs, G code |
| G9 | Business metrics are absent — `report:patient` / `report:db` are manual CLI dumps; nothing answers "how much data are we handling" without a terminal. | med | E / monitor |
| G10 | **[RESOLVED 2026-07-23]** `docs/operations/verification.md` now exists. (Was: no standing "is prod operational?" doc — the best checklist was buried in `docs/dev/migration-do.md`, written for a one-time migration.) | med | 3 |

---

## R — top design flaws (ranked by the review)

| ID | Issue | Severity | Fix phase |
|---|---|---|---|
| R1 | **[RESOLVED 2026-07-23]** reconciler shipped with `reconcile_watermark` seeded to deploy time, registered as `cron-reconciler`. (Was: unbounded backfill → first deploy would mass-notify historical prescriptions; reconciler absent from the jobs table `docs/design/workflow-orchestration.md:44-54,125`.) | critical | 1B |
| R2 | Silent-empty crawl makes the design's "every real fault is loud" promise unfalsifiable (`docs/design/ingestion-crawler.md:16-18`) — an empty-but-successful scrape is indistinguishable from a healthy quiet day. | critical | 1B + 2 |
| R3 | Readiness-gate vs autoheal mutual kill: the first-crawl readiness gate (`docs/design/platform-and-deploy.md:135-138`) can hold the container "unhealthy" long enough for autoheal (`:39-40`) to kill it mid-first-crawl, forever. Liveness must be split from readiness; readiness must never feed autoheal. | critical | 1B |
| R4 | **[RESOLVED 2026-07-23]** reaper shipped (`reapStaleOutboxClaims`, `cron-outbox-reaper`). (Was: outbox claimed-row orphan — no reaper reset `claimed` rows after a worker crash, and "exactly once" rested on an unverified assumption that Zalo dedups on `dedup_key`, `docs/design/delivery-and-outbox.md:72-97,160-163`.) | high | 1B |
| R5 | Webhook admin commands call scheduler functions **cross-container in-process** (`docs/design/inbound-webhook.md:83-84`) — unimplementable as designed; needs durable command rows polled by the scheduler. | high | 1B |
| R6 | Alerting loop is homeless and flap-naive — no owning container/job, no persisted prior state, no cadence, no dedup/suppression; email is the sole channel. | high | 1B + 2 |
| R7 | **[RESOLVED 2026-07-23]** single retry stack on `outbox_messages`. (Was: dual retry machinery — both events and outbox carried attempts/backoff/DLQ semantics `docs/design/readme.md:197-231`; event dead-letter never defined.) | med | 1B |
| R8 | `prom-client` `/metrics` endpoint designed with **no consumer** in the topology; "R2 or Loki" for logs left undecided. Commit to SQL-view metrics + rotated JSON files. | med | 1B |
| R9 | **[RESOLVED 2026-07-23]** design docs now make vietmis-http the path of record. (Was: design set stale on System 1 — `vietmis-http` invisible to `docs/design/`; ingestion design assumed Playwright-only.) | med | 1B |
| R10 | R2 off-site backup broken `403 AccessDenied` → real DR was local-disk-same-host (review-time finding). **Status update: fixed 2026-07-21** (`docs/dev/migration-do.md` cutover item 3; `docs/operations/deploy.md` § backups). Remaining: no restore rehearsal ever run; RPO/RTO never stated; no R2 objects exist from before 2026-07-21. | critical (residual: high) | 2 / G |

---

## M — missing dimensions (no doc covers these at all)

| ID | Issue | Severity | Fix phase |
|---|---|---|---|
| M1 | No schema-migration policy for a **populated** prod DB — `db:init` is untrusted against live data (`docs/dev/migration-do.md:265` prefers explicit `CREATE USER` precisely to keep `db:init` away from a restored schema). | high | 3 |
| M2 | No deploy-rollback procedure for a bad commit on master — and the VM has already OOM-wedged mid-auto-deploy once. Auto-deploy means master merge = prod in minutes with no documented reverse gear. | high | 3 |
| M3 | No disk monitoring — nothing watches the single-VM killer (disk full ends Postgres, logs, backups simultaneously). | high | 2 / G |
| M4 | **[RESOLVED 2026-07-23 partial]** retention doc landed (`docs/operations/data-retention.md`). PII/Google-Sheet dual-write portion may remain open — patient data dual-writes to a Google Sheet, discussed only as a UX bug (`docs/operations/troubleshooting.md` § "Booking complete UI but no row"). | high | 3 |
| M5 | Timezone convention unstated — every cron comment re-derives UTC↔VN by hand; `appointment_date`/`appointment_time` columns are naked VN-local values with no documented policy. | med | 3 |
| M6 | No staging/promotion policy — merging to master deploys to prod within ~2 minutes, and no doc says what must be true before merging. | med | 3 |
| M7 | **[RESOLVED 2026-07-23]** `docs/architecture/security.md` now exists. (Was: NocoDB = full patient DB on the public internet behind one password — no threat model; MinIO S3 public exposure unreviewed; no secrets-rotation policy for SOPS age keys, Zalo secret, DB passwords.) | critical | G |
| M8 | No Zalo platform ops runbook — ZNS template approval flow, quota/billing top-up, and the manual re-auth SPOF (only one person can re-auth the OA) are all undocumented. | med | 3 |
| M9 | **[RESOLVED 2026-07-23]** `docs/operations/runbook.md` now exists. (Was: no alert→action runbook — incident response tribal knowledge; an alert email named a probe but nothing mapped probe → first command → escalation.) | med | 3 |
| M10 | Bus factor 1 — one gmail alert recipient, one SSH key, age keys held by one person, manual Zalo re-auth. Any single loss locks the system. | high | 3 |
| M11 | miniapp deploy process + API contract versioning undocumented; frontend/backend types are hand-synced with no drift check (`WorkingHours` etc. duplicated). | med | 3 |
| M12 | Anonymous-booking daily cap is void — `anon:<uuid>` is freshly generated per request (`docs/design/public-api.md:90-91`), so the per-UID 5/day cap never accumulates for anonymous callers; only the 5/15-min IP limiter stands. | med | 1B |
| M13 | Re-booking `ON CONFLICT UPDATE` + a stable `dedup_key` suppresses the confirm ZNS for a **changed** booking (`docs/design/public-api.md:98-109`) — patient changes the time, gets no new confirmation. | high | 1B |
| M14 | **[RESOLVED 2026-07-24 partial]** fail-loud landed ("BUG #5"): the six failure-signal collectors now map `null`→`down` (`probes.ts:collectHealthInput`, ~:421-438), and `healthcheck.md` was corrected to match. Residual (by design, not a bug): crawler-freshness + payment collectors still degrade to `ok`, notify/inflow to `warn` — a partial-DB failure of *those specific* reads is not paged. (Old `probes.ts:201-206` line ref was stale; audit OBS-2.) | high | 2 |
| M15 | `make prod-cache-bust` deletes `clinic:config:v1` while code caches `clinic:config:v2` — the target is a no-op (audit DATA-10; flagged in CLAUDE.md Commands). Makefile fix is out of scope for the docs-only PR that created this file. | med | 3 |
