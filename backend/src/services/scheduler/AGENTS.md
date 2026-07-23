# services/scheduler — Cron Trigger Orchestration

Scheduled background jobs. `startCronScheduler()` is called once at server boot from [src/index-scheduler.ts](../../../index-scheduler.ts).

**Role:** Timer orchestration only. No business logic — delegates to `services/workflows/` for all patient pipeline work.

**Up:** [AGENTS.md](../../../../AGENTS.md)
**Siblings:** [vietmis-crawler/AGENTS.md](../vietmis-crawler/AGENTS.md) · [db-sync/AGENTS.md](../db-sync/AGENTS.md) · [workflows/AGENTS.md](../workflows/AGENTS.md) · [zalo/AGENTS.md](../zalo/AGENTS.md)
**Shared:** [shared/runner.ts](../../../shared/runner.ts) · [shared/logger.ts](../../../shared/logger.ts)

---

## File map

| File | Purpose |
|---|---|
| [scheduler.ts](scheduler.ts) | Job registration entrypoint |
| [daily-maintenance.ts](daily-maintenance.ts) | Patient sweep + DB repair + gap detection |
| [incremental-prescription-refresh.ts](incremental-prescription-refresh.ts) | Frequent DT scrape + workflow trigger |
| [run-once.ts](run-once.ts) | Manual one-shot job runner (`npm run scheduler:once -- --job=<name>`) |
| [lock.ts](lock.ts) | In-memory lock — prevents crawler jobs from overlapping |
| [crawler-guard.ts](crawler-guard.ts) | Wall-clock guard wrapping crawler jobs |
| [liveness.ts](liveness.ts) | Pure decision logic for the scheduler Docker healthcheck (`GET /health/liveness`) |
| [patient-mismatch-refresh.ts](patient-mismatch-refresh.ts) | Re-sync patients whose vietmis list dates mismatch the DB snapshot |

---

## [scheduler.ts](scheduler.ts)

`startCronScheduler()` is the only export. Schedules are baked in as constants at the top of the file. Job bodies wrap `runService()` from [shared/runner.ts](../../../shared/runner.ts) — that handles logging and prevents unhandled rejections from crashing the process.

Crawler jobs share an exclusive lock (`tryAcquireCrawler`) so two heavy/light crawls never overlap. Lightweight jobs use `tryAcquire` (per-job lock only).

---

## Schedules — code only, redeploy to change

There is no DB override path. Want a different cadence? Edit the constant in [scheduler.ts](scheduler.ts), commit, push — the server's auto-pull picks it up on the next deploy.

| Job | Cadence | Delegates to |
|---|---|---|
| `cron-daily-maintenance` | Daily 02:00 VN | `crawler/` + `db-sync/` |
| `cron-medicines-sync` | Daily 04:00 VN | `crawler/medicines.ts` |
| `cron-incremental-prescription-refresh` | Every 5 min | `vietmis-crawler/` + `workflows/` |
| `cron-reminder-check` | Every 5 min | `workflows/handle-return-reminder` |
| `cron-post-exam-check` | Every 5 min | `workflows/handle-post-checkup` |
| `cron-zalo-token-refresh` | Every 4 h | `shared/zalo/auth` |
| `cron-outbox-worker` | High-frequency drain (`config.outbox.workerIntervalMs`) | `delivery/worker.ts` (`runOutboxDrainOnce`) |
| `cron-outbox-reaper` | Every `config.outbox.reaperIntervalMs` (~1 min) | `shared/db/outbox` (`reapStaleOutboxClaims`) |
| `cron-reconciler` | Every 30 min | `delivery/reconciler.ts` (`runReconcilePass`) |
| `cron-tags-rebuild` | Daily 03:00 VN | `delivery/tags-rebuild.ts` (`rebuildAllClientTags`) |

---

## Notification gating — single switch

Outbound Zalo messages are gated by **one** settings row:

```sql
UPDATE settings SET enabled = false WHERE key_name = 'notifications_enabled';
```

The check lives inside each workflow handler (`handle-prescription-delivery`, `handle-return-reminder`, `handle-post-checkup`). When off, the workflow event is marked `skipped` — the cycle is recorded, the patient gets nothing.

Crawler jobs always run and the `runPending*` runners always fire regardless of the flag. But the scheduler is **no longer** flag-blind: the outbox delivery job `cron-outbox-worker` applies a second, drain-time `notifications_enabled` gate via [shared/db/notifications.ts](../../../shared/db/notifications.ts) (RISK-4) — re-checked once per drain tick, only for gated `workflow_event` rows. When off, those queued messages are held (`gated`), not sent; `appointment` + `admin_notify` rows are never gated. So the flag is consulted in two places now: the workflow handler at enqueue time, and the outbox worker at drain time.

---

## Startup recovery

`checkAndRecoverOnStartup()` queries `scheduler_run_log` for stale jobs and re-fires them immediately on boot. Thresholds live in `STALE_THRESHOLDS` (currently: incremental refresh 30 min, daily maintenance 25 h, zalo token refresh 5 h).

---

## Testing

| What | Level | Notes |
|---|---|---|
| Schedule registration | Unit | Spy on `cron.schedule`, assert cron expressions without triggering jobs |
| Individual job functions | Unit / Integration | Test the called function directly — not via the scheduler |
