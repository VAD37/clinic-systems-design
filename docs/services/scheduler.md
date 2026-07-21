---
name: scheduler-service
description: Service contract for cron trigger orchestration — STUB pending rewrite; the previous body described jobs and DB toggles that never shipped.
---

# Scheduler Service

> Status: STALE — DO NOT TRUST the previous versions of this doc. Full rewrite pending
> (resilience-roadmap Task A.6). Until then trust
> `backend/src/services/scheduler/scheduler.ts`, `backend/src/services/scheduler/AGENTS.md`,
> and `CLAUDE.md` ("Cron jobs" table).

The prior body of this doc was fiction: it listed 5 invented jobs
(`cron-sync-patients`, `cron-poll-new-patients`, `cron-admin-digest`, …) with per-job
`clinic_config` DB toggles that were never implemented, and omitted the liveness/lock/
run-log machinery entirely.

## The 5-line truth (verified 2026-07-21 against `scheduler.ts`)

1. **6 real jobs**, schedules code-baked (no DB toggles — redeploy to change):
   `cron-daily-maintenance` (daily 02:00 VN), `cron-medicines-sync` (daily 04:00 VN),
   `cron-incremental-prescription-refresh` (every 5 min, `setInterval`),
   `cron-reminder-check` (every 5 min), `cron-post-exam-check` (every 5 min),
   `cron-zalo-token-refresh` (every 4 h, `0 */4 * * *`).
2. Crawler jobs share an exclusive in-memory lock; every run is recorded in
   `scheduler_run_log` via `insertSchedulerRun`; crawler jobs run under wall-clock
   timeouts (`runCrawlerGuarded`) after a hang once pinned the lock for 33 days.
3. On boot, `checkAndRecoverOnStartup()` re-fires jobs stale beyond `STALE_THRESHOLDS`
   (incremental 30 min, daily maintenance 25 h, token refresh 5 h).
4. Outbound Zalo messages are gated only by the single `notifications_enabled` settings
   row, checked inside the workflow handlers — the scheduler itself never checks it and
   crawler jobs always run.
5. Full rewrite pending; trust `scheduler.ts` and `CLAUDE.md`.
