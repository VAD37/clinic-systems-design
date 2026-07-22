/**
 * cron/scheduler.ts — Register and start all background cron jobs.
 *
 * Six job types:
 *   daily-maintenance    daily 02:00 VN — patient sweep + DB repair + gap scan
 *   medicines-sync       daily 04:00 VN — full medicines catalog scrape
 *   prescription-refresh every 5 min   — incremental DT refresh from prescription list pages
 *   reminder-check       every 5 min   — send due appointment reminders
 *   post-exam-check      every 5 min   — send due post-examination follow-ups
 *   zalo-token-refresh   every 4 hours — proactive token rotation
 *
 * Schedules are baked in here. Changes require a code commit + redeploy.
 * The single `notifications_enabled` settings row gates all outbound Zalo messages —
 * checked inside the workflow send-handlers, not here. Crawler jobs always run.
 * An in-memory lock prevents crawler jobs from overlapping heavy/light execution.
 */

import cron from "node-cron";
import { runService }                    from "../../shared/runner";
import { logger }                        from "../../shared/logger";
import { getBrowserContext, closeBrowser } from "../vietmis-crawler/browser";
import { runDailyMaintenance }             from "./daily-maintenance";
import { getLoggedInPage }               from "../vietmis-crawler/auth";
import { runIncrementalPrescriptionRefresh } from "./incremental-prescription-refresh";
import { syncMedicinesFromList }             from "../crawler/medicines";
import {
  runPendingReturnReminders,
  runPendingPostCheckups,
}                                        from "../workflows/run-workflow";
import { refreshTokens }                 from "../../shared/zalo/auth";
import { runOutboxDrainOnce, assertClaimLeaseInvariant } from "../delivery/worker";
import { runReconcilePass }              from "../delivery/reconciler";
import { rebuildAllClientTags }          from "../delivery/tags-rebuild";
import { reapStaleOutboxClaims }         from "../../shared/db/outbox";
import { config }                        from "../../shared/config";
import {
  createSchedulerLockState,
  releaseJob as releaseScheduledJob,
  tryAcquireCrawlerJob,
  tryAcquireJob,
} from "./lock";
import {
  insertSchedulerRun,
  getStaleJobs,
}                                        from "../../shared/db/scheduler-log";
import type { JobName }                  from "../../shared/schema";
import { runCrawlerGuarded as guardCrawlerJob } from "./crawler-guard";

const SVC = "cron";

const lockState = createSchedulerLockState();

// ── Crawler hang guard ────────────────────────────────────────────────────────
// A hung Playwright call once pinned the in-memory crawler lock for 33 days: the
// job promise never settled, so the `.finally(releaseJob)` never ran. Each
// crawler job now runs under a wall-clock timeout sized well above its observed
// max duration (incremental ~35s, medicines ~1.3m, daily ~17m). On timeout the
// job promise rejects → the lock releases → and we force-close the browser so
// the next run starts clean. Redeploy to change.
const CRAWLER_TIMEOUT_MS: Partial<Record<JobName, number>> = {
  "cron-incremental-prescription-refresh": 10 * 60 * 1000,    // 10 min
  "cron-medicines-sync":                   30 * 60 * 1000,    // 30 min
  "cron-daily-maintenance":            5 * 60 * 60 * 1000,    // 5 h
};
const DEFAULT_CRAWLER_TIMEOUT_MS = 10 * 60 * 1000;
const CLOSE_BROWSER_TIMEOUT_MS   = 30 * 1000;

/**
 * Run a crawler job body under a wall-clock timeout and always force-close the
 * browser afterward. Guarantees the job promise settles within the timeout so
 * the caller's `.finally(releaseJob)` runs — a hang can never pin the crawler
 * lock longer than the job's limit again.
 */
function runCrawlerGuarded(job: JobName, fn: () => Promise<void>): Promise<void> {
  return guardCrawlerJob(job, fn, {
    timeoutMs:      CRAWLER_TIMEOUT_MS[job] ?? DEFAULT_CRAWLER_TIMEOUT_MS,
    closeTimeoutMs: CLOSE_BROWSER_TIMEOUT_MS,
    closeBrowser,
    onCloseError:   (err) => logger.warn(SVC, "force closeBrowser after crawler job failed/timed out", { job, err: String(err) }),
  });
}

// ── Schedule constants ───────────────────────────────────────────────────────
// All times below are UTC. VN = UTC+7.
const SCHEDULE_DAILY_MAINTENANCE   = "0 19 * * *";     // 02:00 VN
const SCHEDULE_MEDICINES_SYNC      = "0 21 * * *";     // 04:00 VN
const SCHEDULE_REMINDER_CHECK      = "*/5 * * * *";    // every 5 min
const SCHEDULE_POST_EXAM_CHECK     = "*/5 * * * *";    // every 5 min
const SCHEDULE_ZALO_TOKEN_REFRESH  = "0 */4 * * *";    // every 4h
const SCHEDULE_RECONCILER          = "*/30 * * * *";   // every 30 min
const SCHEDULE_TAGS_REBUILD        = "0 20 * * *";     // 03:00 VN
const INCREMENTAL_PRESCRIPTION_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/** Acquire crawler-exclusive lock; logs and returns false if another crawler job is active. */
function tryAcquireCrawler(jobName: JobName): boolean {
  const result = tryAcquireCrawlerJob(lockState, jobName);
  if (!result.acquired) {
    logger.info(SVC, `${jobName} skipped — crawler job already running`, {
      activeCrawlerJob: result.activeCrawlerJob,
    });
    return false;
  }
  return true;
}

function tryAcquire(jobName: JobName): boolean {
  return tryAcquireJob(lockState, jobName);
}

function releaseJob(jobName: JobName): void {
  releaseScheduledJob(lockState, jobName);
}

// ── Startup recovery thresholds ───────────────────────────────────────────────
// Jobs that haven't had a successful run within these windows are re-triggered
// immediately on server restart to catch up for any downtime.
const STALE_THRESHOLDS: Partial<Record<JobName, number>> = {
  "cron-incremental-prescription-refresh": 30 * 60 * 1000,      // 30 minutes
  "cron-daily-maintenance":               25 * 60 * 60 * 1000,  // 25 hours
  // 4h cron + 25h token validity — 5h threshold catches one missed tick.
  "cron-zalo-token-refresh":               5 * 60 * 60 * 1000,  // 5 hours
};

/**
 * On startup, check which jobs haven't run recently and fire them immediately.
 * Non-blocking — errors are logged but never thrown.
 */
async function checkAndRecoverOnStartup(): Promise<void> {
  let staleJobs: JobName[];
  try {
    staleJobs = await getStaleJobs(STALE_THRESHOLDS);
  } catch (err) {
    logger.warn(SVC, "startup recovery: could not query stale jobs", { err: String(err) });
    return;
  }

  if (staleJobs.length === 0) {
    logger.info(SVC, "startup recovery: all jobs are fresh — nothing to recover");
    return;
  }

  logger.info(SVC, "startup recovery: stale jobs detected — triggering immediately", { staleJobs });

  for (const job of staleJobs) {
    switch (job) {
      case "cron-incremental-prescription-refresh": {
        if (!tryAcquireCrawler(job)) break;
        const startedAt = new Date();
        let capturedSummary: Record<string, unknown> | undefined;
        runService("cron:incremental-prescription-refresh (recovery)", async () => {
          await runCrawlerGuarded("cron-incremental-prescription-refresh", async () => {
            capturedSummary = (await runIncrementalPrescriptionRefresh()) as unknown as Record<string, unknown>;
            logger.info(SVC, "startup recovery: incremental-prescription-refresh complete", capturedSummary);
          });
        }).then((result) => {
          void insertSchedulerRun({
            job_name:    job,
            started_at:  startedAt,
            finished_at: new Date(),
            ok:          result.ok,
            duration_ms: result.durationMs,
            summary:     capturedSummary ?? null,
            error_msg:   result.error ?? null,
          });
        }).finally(() => releaseJob(job));
        break;
      }

      case "cron-zalo-token-refresh": {
        if (!tryAcquire(job)) break;
        const startedAt = new Date();
        runService("cron:zalo-token-refresh (recovery)", async () => {
          await refreshTokens();
          logger.info(SVC, "startup recovery: zalo-token-refresh complete");
        }).then((result) => {
          void insertSchedulerRun({
            job_name:    job,
            started_at:  startedAt,
            finished_at: new Date(),
            ok:          result.ok,
            duration_ms: result.durationMs,
            summary:     null,
            error_msg:   result.error ?? null,
          });
        }).finally(() => releaseJob(job));
        break;
      }

      case "cron-daily-maintenance": {
        if (!tryAcquireCrawler(job)) break;
        const startedAt = new Date();
        let capturedSummary: Record<string, unknown> | undefined;
        runService("cron:daily-maintenance (recovery)", async () => {
          await runCrawlerGuarded("cron-daily-maintenance", async () => {
            const ctx  = await getBrowserContext();
            const page = await getLoggedInPage(ctx);
            try {
              const result = await runDailyMaintenance(page, ctx);
              capturedSummary = result as unknown as Record<string, unknown>;
              logger.info(SVC, "startup recovery: daily-maintenance complete", result);
            } finally {
              await closeBrowser();
            }
          });
        }).then((result) => {
          void insertSchedulerRun({
            job_name:    job,
            started_at:  startedAt,
            finished_at: new Date(),
            ok:          result.ok,
            duration_ms: result.durationMs,
            summary:     capturedSummary ?? null,
            error_msg:   result.error ?? null,
          });
        }).finally(() => releaseJob(job));
        break;
      }

      default:
        break;
    }
  }
}

export async function startCronScheduler(): Promise<void> {
  // Fail fast if the outbox claim-lease invariant is violated (CRIT-2): the reaper must
  // never be able to reclaim a row a live worker is still sending. Throws a clear config
  // error before any interval is registered — see services/delivery/worker.ts.
  assertClaimLeaseInvariant();

  // ── 1. daily-maintenance: full nightly sweep (02:00 VN) ──────────────────────
  cron.schedule(SCHEDULE_DAILY_MAINTENANCE, () => {
    const job: JobName = "cron-daily-maintenance";
    if (!tryAcquireCrawler(job)) return;
    const startedAt = new Date();
    let capturedSummary: Record<string, unknown> | undefined;
    runService("cron:daily-maintenance", async () => {
      await runCrawlerGuarded("cron-daily-maintenance", async () => {
        const ctx  = await getBrowserContext();
        const page = await getLoggedInPage(ctx);
        try {
          const result = await runDailyMaintenance(page, ctx);
          logger.info(SVC, "daily-maintenance complete", result);
          capturedSummary = result as unknown as Record<string, unknown>;
        } finally {
          await closeBrowser();
        }
      });
    }).then((result) => {
      void insertSchedulerRun({
        job_name:    job,
        started_at:  startedAt,
        finished_at: new Date(),
        ok:          result.ok,
        duration_ms: result.durationMs,
        summary:     capturedSummary ?? null,
        error_msg:   result.error ?? null,
      });
    }).finally(() => releaseJob(job));
  });

  // ── 2. medicines-sync: daily catalog scrape (04:00 VN) ──────────────────────
  cron.schedule(SCHEDULE_MEDICINES_SYNC, () => {
    const job: JobName = "cron-medicines-sync";
    if (!tryAcquireCrawler(job)) return;
    const startedAt = new Date();
    let capturedSummary: Record<string, unknown> | undefined;
    runService("cron:medicines-sync", async () => {
      await runCrawlerGuarded("cron-medicines-sync", async () => {
        const ctx  = await getBrowserContext();
        const page = await getLoggedInPage(ctx);
        try {
          const result = await syncMedicinesFromList(page);
          logger.info(SVC, "medicines-sync complete", result);
          capturedSummary = result as unknown as Record<string, unknown>;
        } finally {
          await closeBrowser();
        }
      });
    }).then((result) => {
      void insertSchedulerRun({
        job_name:    job,
        started_at:  startedAt,
        finished_at: new Date(),
        ok:          result.ok,
        duration_ms: result.durationMs,
        summary:     capturedSummary ?? null,
        error_msg:   result.error ?? null,
      });
    }).finally(() => releaseJob(job));
  });

  // ── 3. prescription-refresh: frequent incremental DT sync ─────────────────
  setInterval(() => {
    const job: JobName = "cron-incremental-prescription-refresh";
    if (!tryAcquireCrawler(job)) return;
    const startedAt = new Date();
    let capturedSummary: Record<string, unknown> | undefined;
    runService("cron:incremental-prescription-refresh", async () => {
      await runCrawlerGuarded("cron-incremental-prescription-refresh", async () => {
        const summary = await runIncrementalPrescriptionRefresh();
        logger.info(SVC, "incremental-prescription-refresh complete", summary);
        capturedSummary = summary as unknown as Record<string, unknown>;
      });
    }).then((result) => {
      void insertSchedulerRun({
        job_name:    job,
        started_at:  startedAt,
        finished_at: new Date(),
        ok:          result.ok,
        duration_ms: result.durationMs,
        summary:     capturedSummary ?? null,
        error_msg:   result.error ?? null,
      });
    }).finally(() => releaseJob(job));
  }, INCREMENTAL_PRESCRIPTION_REFRESH_INTERVAL_MS);

  // ── 4. reminder-check: due appointment reminders (every 5 min) ──────────────
  cron.schedule(SCHEDULE_REMINDER_CHECK, () => {
    const job: JobName = "cron-reminder-check";
    if (!tryAcquire(job)) return;
    const startedAt = new Date();
    let capturedSummary: Record<string, unknown> | undefined;
    runService("cron:reminder-check", async () => {
      const summary = await runPendingReturnReminders();
      logger.info(SVC, "reminder-check complete", summary);
      capturedSummary = summary as unknown as Record<string, unknown>;
    }).then((result) => {
      void insertSchedulerRun({
        job_name:    job,
        started_at:  startedAt,
        finished_at: new Date(),
        ok:          result.ok,
        duration_ms: result.durationMs,
        summary:     capturedSummary ?? null,
        error_msg:   result.error ?? null,
      });
    }).finally(() => releaseJob(job));
  });

  // ── 5. post-exam-check: due post-examination follow-ups (every 5 min) ──────
  cron.schedule(SCHEDULE_POST_EXAM_CHECK, () => {
    const job: JobName = "cron-post-exam-check";
    if (!tryAcquire(job)) return;
    const startedAt = new Date();
    let capturedSummary: Record<string, unknown> | undefined;
    runService("cron:post-exam-check", async () => {
      const summary = await runPendingPostCheckups();
      logger.info(SVC, "post-exam-check complete", summary);
      capturedSummary = summary as unknown as Record<string, unknown>;
    }).then((result) => {
      void insertSchedulerRun({
        job_name:    job,
        started_at:  startedAt,
        finished_at: new Date(),
        ok:          result.ok,
        duration_ms: result.durationMs,
        summary:     capturedSummary ?? null,
        error_msg:   result.error ?? null,
      });
    }).finally(() => releaseJob(job));
  });

  // ── 6. zalo-token-refresh: proactive token rotation (every 4h) ──────────────
  // 25h access-token validity; 4h cron gives ~6 retry slots before expiry.
  cron.schedule(SCHEDULE_ZALO_TOKEN_REFRESH, () => {
    const job: JobName = "cron-zalo-token-refresh";
    if (!tryAcquire(job)) return;
    const startedAt = new Date();
    runService("cron:zalo-token-refresh", async () => {
      await refreshTokens();
      logger.info(SVC, "zalo-token-refresh complete");
    }).then((result) => {
      void insertSchedulerRun({
        job_name:    job,
        started_at:  startedAt,
        finished_at: new Date(),
        ok:          result.ok,
        duration_ms: result.durationMs,
        summary:     null,
        error_msg:   result.error ?? null,
      });
    }).finally(() => releaseJob(job));
  });

  // ── 7. outbox worker: drain the delivery queue ──────────────────────────────
  // High-frequency drainer. DELIBERATELY writes NO scheduler_run_log row per tick
  // (~5760/day at 15s would flood the log); it only logs when a tick did work. The
  // single retry stack lives on outbox_messages, so a crash mid-tick loses nothing
  // (the reaper below reclaims stale claims). runService keeps a throw from crashing
  // the process. On an empty table (no producers until F3) every tick is a no-op.
  setInterval(() => {
    const job: JobName = "cron-outbox-worker";
    if (!tryAcquire(job)) return;
    runService("cron:outbox-worker", async () => {
      const r = await runOutboxDrainOnce();
      if (r.sent + r.retried + r.dead + r.skipped + r.gated + r.deferred > 0) logger.info(SVC, "outbox drain", r);
    }).finally(() => releaseJob(job));
  }, config.outbox.workerIntervalMs);

  // ── 8. outbox reaper: reset stale claims ────────────────────────────────────
  // Resets rows a crashed worker left 'claimed' past the TTL back to 'pending'
  // (attempts+1). Runs at a 1-min cadence, so — unlike the worker — it DOES write a
  // scheduler_run_log row per run (the volume is fine and the health board wants it).
  setInterval(() => {
    const job: JobName = "cron-outbox-reaper";
    if (!tryAcquire(job)) return;
    const startedAt = new Date();
    runService("cron:outbox-reaper", async () => {
      const n = await reapStaleOutboxClaims(config.outbox.claimTtlMinutes);
      if (n > 0) logger.warn(SVC, "reaped stale outbox claims", { n });
    }).then((result) => {
      void insertSchedulerRun({
        job_name:    job,
        started_at:  startedAt,
        finished_at: new Date(),
        ok:          result.ok,
        duration_ms: result.durationMs,
        summary:     null,
        error_msg:   result.error ?? null,
      });
    }).finally(() => releaseJob(job));
  }, config.outbox.reaperIntervalMs);

  // ── 9. reconciler: derive missing prescription_delivery events (every 30 min) ──
  // Watermark-bounded (reconcile_watermark seeded to the deploy timestamp) so the FIRST
  // pass never backfills historical prescriptions. Lightweight tryAcquire job — no crawler
  // lock. Fires each derived delivery through the SAME handlePrescriptionDelivery path as the
  // crawler, so the stable outbox dedup_key makes a re-derive idempotent (NOTE-7). Writes a
  // scheduler_run_log row per run (1-per-30-min volume is fine and the health board wants it).
  cron.schedule(SCHEDULE_RECONCILER, () => {
    const job: JobName = "cron-reconciler";
    if (!tryAcquire(job)) return;
    const startedAt = new Date();
    let capturedSummary: Record<string, unknown> | undefined;
    runService("cron:reconciler", async () => {
      const summary = await runReconcilePass();
      logger.info(SVC, "reconciler complete", summary);
      capturedSummary = {
        backfilled:          summary.backfilled,
        reDriven:            summary.reDriven,
        watermarkAdvancedTo: summary.watermarkAdvancedTo.toISOString(),
      };
    }).then((result) => {
      void insertSchedulerRun({
        job_name:    job,
        started_at:  startedAt,
        finished_at: new Date(),
        ok:          result.ok,
        duration_ms: result.durationMs,
        summary:     capturedSummary ?? null,
        error_msg:   result.error ?? null,
      });
    }).finally(() => releaseJob(job));
  });

  // ── 10. tags-rebuild: refresh the derived clients.tags cache (daily 03:00 VN) ──
  // Rebuilds clients.tags from the newest prescription cycle's events for every client.
  // A non-authoritative, rebuildable cache with no live consumer — deterministic, so a
  // re-run yields byte-identical tags. Lightweight tryAcquire job (no crawler lock);
  // writes a scheduler_run_log row per run (1-per-day volume is fine).
  cron.schedule(SCHEDULE_TAGS_REBUILD, () => {
    const job: JobName = "cron-tags-rebuild";
    if (!tryAcquire(job)) return;
    const startedAt = new Date();
    let capturedSummary: Record<string, unknown> | undefined;
    runService("cron:tags-rebuild", async () => {
      const summary = await rebuildAllClientTags();
      logger.info(SVC, "tags-rebuild complete", summary);
      capturedSummary = summary as unknown as Record<string, unknown>;
    }).then((result) => {
      void insertSchedulerRun({
        job_name:    job,
        started_at:  startedAt,
        finished_at: new Date(),
        ok:          result.ok,
        duration_ms: result.durationMs,
        summary:     capturedSummary ?? null,
        error_msg:   result.error ?? null,
      });
    }).finally(() => releaseJob(job));
  });

  logger.info(SVC, "scheduler started", {
    dailyMaintenanceSchedule: `${SCHEDULE_DAILY_MAINTENANCE} (02:00 VN)`,
    medicinesSyncSchedule:    `${SCHEDULE_MEDICINES_SYNC} (04:00 VN)`,
    reminderCheckSchedule:    SCHEDULE_REMINDER_CHECK,
    postExamCheckSchedule:    SCHEDULE_POST_EXAM_CHECK,
    zaloTokenRefreshSchedule: SCHEDULE_ZALO_TOKEN_REFRESH,
    prescriptionRefreshIntervalMs: INCREMENTAL_PRESCRIPTION_REFRESH_INTERVAL_MS,
    outboxWorkerIntervalMs:   config.outbox.workerIntervalMs,
    outboxReaperIntervalMs:   config.outbox.reaperIntervalMs,
    reconcilerSchedule:       `${SCHEDULE_RECONCILER} (every 30 min)`,
    tagsRebuildSchedule:      `${SCHEDULE_TAGS_REBUILD} (03:00 VN)`,
  });

  // ── Startup recovery: re-run stale jobs immediately if server was down ─────
  await checkAndRecoverOnStartup();
}
