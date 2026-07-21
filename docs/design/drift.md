---
name: design-drift
description: Design-vs-code drift matrix — for every mechanism the target design names, where the code actually stands today (implemented / partial / absent / code-ahead-of-design), with file:line evidence.
---

# Design ↔ Code Drift Matrix

**Read alongside [`readme.md`](readme.md) and [`../dev/audit.md`](../dev/audit.md).** The
design docs describe the *target*; the audit lists *defects*; this file answers a third
question — **for each mechanism the design names, does the code have it today?** Every row is
verified against source at the commit that introduced this file. Update rows as mechanisms
land; a stale drift matrix is worse than none.

**Status key:** `implemented` (exists and is live) · `implemented-but-gated` (exists, off by
default) · `partial` (a fragment exists) · `absent` (no code match) ·
`code-ahead-of-design` (the code is further along than the docs assumed).

| Design mechanism | Doc ref | Code status | Evidence |
|---|---|---|---|
| Health report module (`ok\|warn\|down` ladder, probes, daily job) | [`observability.md`](observability.md) Pillar 3 | **implemented** | `backend/src/services/healthcheck/` — `report.ts` (pure classifier), `probes.ts`, `render.ts`, `run.ts`; wired in `index-api.ts` |
| Alert email + dead-man's-switch | [`observability.md`](observability.md) Alerting 2/3 | **implemented-but-gated** | `services/healthcheck/notify.ts` (`sendAlertEmail`, `pingHealthchecks`); gated by `HEALTHCHECK_ENABLED`, default **false** (`shared/config.ts:136`) |
| Watchdog: stale-job recovery + liveness probe | [`workflow-orchestration.md`](workflow-orchestration.md) · [`observability.md`](observability.md) Pillar 3 | **implemented** | `shared/db/scheduler-log.ts:101` (`getStaleJobs`, keyed on last *successful* run); `index-scheduler.ts:52-75` (`/health/liveness` → autoheal) |
| Structured `LogEvent` / JSON logging + `correlationId` | [`readme.md` §5.6](readme.md#56-structured-log--correlation-system-7) | **absent** | `shared/logger.ts:17-19` formats plain text lines; no level threshold, no correlation id; DB sink drops silently (`logger.ts:51`) |
| Transactional outbox (`outbox_messages` + worker) | [`readme.md` §5.4](readme.md#54-transactional-outbox-system-4) · [`delivery-and-outbox.md`](delivery-and-outbox.md) | **absent** | no `outbox` match anywhere in `backend/src`; sends are inline in handlers/API |
| Workflow-event reconciler (+ `reconcile_watermark`) | [`workflow-orchestration.md`](workflow-orchestration.md) | **absent** | events still created from scrape-time "new" (`services/scheduler/incremental-prescription-refresh.ts:136`). The only "reconcile" in code is the client *exam-date* recompute in `daily-maintenance.ts:325-335` — a different mechanism |
| Reaper (reset stale `claimed` rows, events + outbox) | [`workflow-orchestration.md`](workflow-orchestration.md) jobs table | **absent** | no claim state exists to reap — `shared/db/workflows.ts` transitions are unconditional in-place UPDATEs (DEL-1) |
| Readiness endpoint (`/health/ready`, first successful run) | [`platform-and-deploy.md`](platform-and-deploy.md) · [`observability.md`](observability.md) Pillar 3 | **absent** | `index-scheduler.ts` exposes only `/health`, `/health/zalo-token`, `/health/liveness` |
| `vietmis-http` browser-free ingestion | [`ingestion-crawler.md`](ingestion-crawler.md) | **code-ahead-of-design** | built + live-parity-verified (`services/vietmis-http/`, `npm run http:parity`) but **unwired**: no import outside its own module; every crawl job still boots the Playwright stack (`incremental-prescription-refresh.ts:12-23` imports `vietmis-crawler/browser` + `auth`) |
| Business metrics (SQL views → report/digest) | [`observability.md`](observability.md) Pillar 2 | **absent** | no views; `healthcheck/probes.ts` hand-recomputes 24 h aggregates on demand |
| Zalo send retry/backoff keyed on `retryable` | [`delivery-and-outbox.md`](delivery-and-outbox.md) worker step 4 | **partial** | `shared/zalo/client.ts:93-98` — one-shot auth retry only; no backoff, rate-limit `-32` never retried (CRAWL-3). The `ZaloApiError` taxonomy with `isRetryable` exists (`shared/zalo/errors.ts`) but nothing consumes the bit |
| Durable admin command rows (`admin_commands`) | [`inbound-webhook.md`](inbound-webhook.md) | **absent** | `services/zalo/webhook.ts:54-66` runs commands in-process and discards the result; no `admin_commands` table in `db/schema.sql` |

## How to read the two "ahead" columns together

The biggest *risk* rows are the absent coordination mechanisms (outbox, reconciler, reaper) —
the design leans its delivery guarantees on them. The biggest *free win* row is
`vietmis-http`: the code already paid for the path of record; wiring
`incremental-prescription-refresh` to `VietmisClient` is the highest-leverage single change in
the register (Chromium off the 5-min path, ~288 boots/day).

**Cross-refs:** [`readme.md` §7](readme.md#7-migration-stance-how-we-get-there-without-a-rewrite)
(the P0→P2 sequencing these rows land in) · [`../dev/audit.md`](../dev/audit.md) (defect IDs
behind each absent mechanism).
