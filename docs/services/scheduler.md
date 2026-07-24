---
name: scheduler-service
description: Service contract for the scheduler container — the 10 real cron jobs, run-log audit chain, startup recovery, liveness/autoheal, and the crawler lock machinery behind the 33-day outage.
---

# scheduler — Status: CURRENT (verified 2026-07-21)

> Full rewrite from `backend/src/services/scheduler/scheduler.ts` +
> `backend/src/index-scheduler.ts` (the previous doc body was fiction; the interim stub
> is superseded by this). Template: [_template.md](_template.md).

## PURPOSE

Runs every piece of background automation: vietmis crawls, patient-notification
workflow runners, and Zalo token rotation, as the single `backend-scheduler` container.
If it dies: no new prescriptions are detected, no patient messages go out, and the Zalo
access token expires within ~25 h.

## MUST / MUST NOT

- **MUST run as exactly one instance** (replicas = 1). All mutual exclusion is
  in-memory (`lock.ts`); a second instance double-sends and overlaps crawls
  (audit DEL-7).
- **MUST be the only container with `ZALO_CAN_REFRESH_TOKENS=true`** — the
  refresh_token is single-use on Zalo's side; any other writer burns it.
- Crawler job bodies **MUST run under `runCrawlerGuarded`** (wall-clock timeout +
  forced browser close) — an unguarded hang pinned the crawler lock for **33 days**.
- Every job tick **MUST record a `scheduler_run_log` row** via `insertSchedulerRun`
  (success or failure) — liveness, startup recovery, and the health report all read it.
- MUST NOT contain business logic — timer orchestration only; delegates to
  `services/workflows/`, `services/crawler/`, `shared/zalo/`.
- MUST NOT check `notifications_enabled` — that gate lives inside the workflow
  handlers; crawler jobs always run.
- Schedules are code constants — no DB toggles; redeploy to change
  ([../operations/config-surface.md](../operations/config-surface.md)).

## LOGIC

1. **Boot** (`index-scheduler.ts:81-128`): `ensureBucket()` (MinIO, non-fatal) →
   `refreshTokens()` — failure is `error`-level and recorded as a failed
   `cron-zalo-token-refresh` run — → `startCronScheduler()`.
2. **Job registration** (`scheduler.ts:218-385`): ten jobs (table below). Each tick:
   `tryAcquireCrawler`/`tryAcquire` (skip + info log if held) → `runService(name, body)`
   (`shared/runner.ts` — catches everything, returns `{ok, durationMs, error}`) →
   `insertSchedulerRun(...)` → `.finally(releaseJob)`.
3. **Crawler guard** (`scheduler.ts:55-76` → `crawler-guard.ts:26-41`): body under a
   per-job wall-clock timeout — incremental 10 min, medicines 30 min, daily 5 h — then
   a bounded (30 s) forced `closeBrowser()` so the next run gets a fresh Chromium.
4. **Startup stale-job recovery** (`checkAndRecoverOnStartup`, `scheduler.ts:121-216`):
   `getStaleJobs(STALE_THRESHOLDS)` (`shared/db/scheduler-log.ts:101` — keyed off the
   last **successful** run; never-ran counts as stale) → immediately re-fires
   incremental refresh (stale > 30 min), daily maintenance (> 25 h), token refresh
   (> 5 h). Non-blocking; errors logged, never thrown.
5. **Liveness** (`GET /health/liveness`, `index-scheduler.ts:52-75` → `liveness.ts`):
   unhealthy (503) when (a) **wedge** — the most recent incremental-refresh run
   *regardless of ok* is older than 45 min, meaning no run even completed (a
   completed-but-failed run writes a row and is deliberately NOT a wedge — restarting a
   failing-but-running crawler would loop), or (b) the 00:00-VN **hygiene-restart
   window**, self-throttled by a 12 h min-uptime gate. Docker healthcheck (60 s × 3,
   300 s start grace) → autoheal restart.
6. **Other endpoints:** `GET /health` returns `uptimeSeconds` (feeds the api-side
   `daily-reset` check); `GET /health/zalo-token` returns 503 when < 2 h to expiry.

### The 10 jobs (schedules in UTC; VN derivation in [../operations/conventions.md](../operations/conventions.md))

| Job | Cadence | Delegates to | Observed duration |
|---|---|---|---|
| `cron-daily-maintenance` | `0 19 * * *` (02:00 VN) | `daily-maintenance.ts` — 6-phase sweep incl. `runIntegrityCheck` | ~17 min |
| `cron-medicines-sync` | `0 21 * * *` (04:00 VN) | `crawler/medicines.ts` | ~1.3 min |
| `cron-incremental-prescription-refresh` | `setInterval` 5 min | `incremental-prescription-refresh.ts` (drain → activity check → scan ≤ 100 pages/≤ 50 patients → create `prescription_delivery`, handler enqueues to outbox) | ~35 s |
| `cron-reminder-check` | `*/5 * * * *` | `workflows/run-workflow.ts:runPendingReturnReminders` (enqueues to outbox) | seconds |
| `cron-post-exam-check` | `*/5 * * * *` | `workflows/run-workflow.ts:runPendingPostCheckups` (enqueues to outbox) | seconds |
| `cron-zalo-token-refresh` | `0 */4 * * *` + boot | `shared/zalo/auth.ts:refreshTokens` | seconds |
| `cron-reconciler` | `setInterval` 30 min | re-derives missing `prescription_delivery` events from DB state (`reconcile_watermark` seeded to deploy time) | seconds |
| `cron-tags-rebuild` | `0 20 * * *` (03:00 VN) | rebuilds `clients.tags` from `patient_workflow_events` | seconds |
| `cron-outbox-worker` | `setInterval` ~15 s | `services/delivery/worker.ts` — drains `outbox_messages` via `FOR UPDATE SKIP LOCKED`, sends with retry/backoff, dead-letters after `OUTBOX_MAX_ATTEMPTS`; `notifications_enabled` gate at drain time | seconds |
| `cron-outbox-reaper` | `setInterval` ~1 min | reclaims outbox rows stuck `in-flight` back to `pending` | seconds |

## DATA IN / OUT

| Boundary | Type | Defined in |
|---|---|---|
| run audit (write) | `SchedulerRunLogInsert` → `scheduler_run_log` | `shared/schema.ts:491` |
| run audit (read) | `SchedulerRunLog`, `JobName` | `shared/schema.ts:480,495` |
| job summaries | `IncrementalPrescriptionRefreshSummary` (and per-job result objects) into `scheduler_run_log.summary` JSONB | `incremental-prescription-refresh.ts:43` |
| workflow events (via incremental refresh) | `PatientWorkflowEventInsert` → `patient_workflow_events` | `shared/schema.ts:476` |
| outbox (enqueue via handlers; drain via `cron-outbox-worker`/`cron-outbox-reaper`) | `OutboxMessageInsert` → `outbox_messages` | `shared/schema.ts` |
| reconcile watermark (read/write by `cron-reconciler`) | `reconcile_watermark` | `db/schema.sql` |
| Zalo tokens | `.secrets/zalo-tokens.json` (file, sole writer) | `shared/zalo/auth.ts` |
| crawled data | `Crawler*` structs → `services/crawler` → `db-sync` → `vietmis_*` tables | `shared/schema.ts` |

## RUN ALONE

```bash
cd backend && npm run start:scheduler        # the real container entrypoint (full env)
# one job, one shot, no cron registration:
npm run scheduler:once -- --job=<sync-patients|daily-maintenance|incremental-prescription-refresh|reminder-check|post-exam-check>
```

Minimal env: DB vars; `VIETMIS_USER`/`VIETMIS_PASS` + MinIO for crawler jobs; Zalo vars
for the boot refresh. In prod containers use `node dist/...` — there is no `src/`/`tsx`
([../operations/troubleshooting.md](../operations/troubleshooting.md)).

## HEALTHY RUN LOOKS LIKE

Boot: `MinIO bucket ensured on startup` → `Zalo tokens refreshed on startup` →
`startup recovery: all jobs are fresh — nothing to recover` (or `stale jobs detected`
+ recovery runs) → `scheduler started {schedules}` — ~4–6 info lines.

A quiet incremental tick (most ticks — no new activity), 3–4 info lines in ~5–15 s:

```
INFO [cron:incremental-prescription-refresh] started
INFO [cron-prescription-refresh] Starting incremental prescription refresh {"limits":...}
INFO [cron-prescription-refresh] No activity change detected — skipping prescription scan
INFO [cron:incremental-prescription-refresh] completed {"durationMs":9000}
```

…plus one `scheduler_run_log` row: `ok = t`, `summary.skipped = true`. A tick with new
prescriptions adds per-page/per-patient lines and `prescription_delivery event created`
+ workflow-handler `done` lines (~35 s). Tables touched: `scheduler_run_log` always;
`vietmis_*`, `patient_workflow_events`, `zalo_messages` only when there is new data.
`/health/liveness` → `{"healthy":true,"reason":"ok"}`; uptime resets nightly (< 26 h).

## VALIDATE

Dev — the decision logic is unit-tested:

```bash
cd backend && npx vitest run --project=unit tests/unit/scheduler/
# liveness.test.ts · scheduler-lock.test.ts · crawler-guard.test.ts · patient-mismatch.test.ts
```

Prod — one query + one probe ([../operations/verification.md](../operations/verification.md) steps 4–6, 9):

```bash
docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c \
  "SELECT job_name, ok, started_at FROM scheduler_run_log ORDER BY started_at DESC LIMIT 5;"
# expect a cron-incremental-prescription-refresh row, ok=t, within ~10 min
docker exec clinic_backend_scheduler node -e \
  "fetch('http://localhost:3001/health/liveness').then(r=>r.text()).then(console.log)"
```
