/**
 * cron/scheduler.ts — Register and start all background cron jobs.
 *
 * Six job types:
 *   sync-patients        daily (default 02:00 VN) — capped full patient+prescription crawl → sync clients
 *   prescription-refresh every N min (default 5) — incremental DT refresh from prescription list pages
 *   daily-maintenance    daily (default 03:00 VN) — DB gap repair + full vietmis gap detection
 *   reminder-check       every 5 minutes — send due appointment reminders
 *   post-exam-check      every 5 minutes — send due post-examination follow-ups
 *   admin-digest         daily (default 14:00 VN) — send admin summary message
 *
 * Schedules loaded from appCache (merges clinic_config DB overrides) at startup.
 * Per-job enabled toggles are read from clinic_config on EACH tick — toggle without restart.
 * An in-memory lock prevents crawler jobs from overlapping heavy/light execution.
 */

import cron from "node-cron";
import fs   from "fs/promises";
import { appCache }                      from "../../shared/cache-file";
import { runService }                    from "../../shared/runner";
import { logger }                        from "../../shared/logger";
import { query }                         from "../../db/client";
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
import type { ClinicSettingKey, JobName } from "../../shared/schema";
import { config }                        from "../../shared/config";

const SVC = "cron";

const lockState = createSchedulerLockState();

const SEED_FILE = config.paths.seedFile;

/**
 * Seed any missing cron config keys from seed-data.json (clinic_config section).
 * Uses ON CONFLICT DO NOTHING — existing DB values are never overwritten.
 * This ensures NocoDB always shows every key, ready to edit.
 */
async function ensureConfigDefaults(): Promise<void> {
  let entries: Record<string, unknown>;
  try {
    const raw  = await fs.readFile(SEED_FILE, "utf-8");
    const seed = JSON.parse(raw) as { clinic_config: Record<string, unknown> };
    entries = seed.clinic_config;
  } catch (err) {
    logger.warn(SVC, "could not read seed-data.json — skipping config seed", { err: String(err) });
    return;
  }

  try {
    for (const [key, value] of Object.entries(entries)) {
      const serialized = typeof value === "string" ? value : JSON.stringify(value);
      await query(
        `INSERT INTO clinic_config (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO NOTHING`,
        [key, serialized],
      );
    }
    logger.info(SVC, "config defaults ensured", { file: SEED_FILE });
  } catch (err) {
    logger.warn(SVC, "could not seed config defaults — continuing with in-memory defaults", { err: String(err) });
  }
}

/** Read per-job enabled flag from settings table. Defaults to true if key is missing. */
async function isEnabled(key: ClinicSettingKey): Promise<boolean> {
  try {
    const res = await query<{ enabled: boolean }>(
      "SELECT enabled FROM settings WHERE key_name = $1",
      [key],
    );
    const row = res.rows[0];
    if (!row) return true;  // missing key → enabled
    return row.enabled !== false;
  } catch {
    return true;  // DB error → default enabled
  }
}

/** Guard: skip if job already running OR disabled in DB. Returns true if job should run. */
async function tryAcquire(jobName: JobName, enabledKey: ClinicSettingKey): Promise<boolean> {
  if (!(await isEnabled(enabledKey))) {
    logger.info(SVC, `${jobName} is disabled — skipping`);
    return false;
  }
  return tryAcquireJob(lockState, jobName);
}

async function tryAcquireCrawler(jobName: JobName, enabledKey: ClinicSettingKey): Promise<boolean> {
  if (!(await isEnabled(enabledKey))) {
    logger.info(SVC, `${jobName} is disabled — skipping`);
    return false;
  }
  const result = tryAcquireCrawlerJob(lockState, jobName);
  if (!result.acquired) {
    logger.info(SVC, `${jobName} skipped — crawler job already running`, {
      activeCrawlerJob: result.activeCrawlerJob,
    });
    return false;
  }
  return true;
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
 * Uses the same enable/lock guards as the regular cron path.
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
        tryAcquireCrawler(job, "cron_incremental_prescription_refresh").then((ok) => {
          if (!ok) return;
          const startedAt = new Date();
          let capturedSummary: Record<string, unknown> | undefined;
          runService("cron:incremental-prescription-refresh (recovery)", async () => {
            capturedSummary = (await runIncrementalPrescriptionRefresh()) as unknown as Record<string, unknown>;
            logger.info(SVC, "startup recovery: incremental-prescription-refresh complete", capturedSummary);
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
        break;
      }

      case "cron-zalo-token-refresh": {
        tryAcquire(job, "cron_zalo_token_refresh").then((ok) => {
          if (!ok) return;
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
        });
        break;
      }

      case "cron-daily-maintenance": {
        tryAcquireCrawler(job, "cron_daily_maintenance").then((ok) => {
          if (!ok) return;
          const startedAt = new Date();
          let capturedSummary: Record<string, unknown> | undefined;
          runService("cron:daily-maintenance (recovery)", async () => {
            const ctx  = await getBrowserContext();
            const page = await getLoggedInPage(ctx);
            try {
              const result = await runDailyMaintenance(page, ctx);
              capturedSummary = result as unknown as Record<string, unknown>;
              logger.info(SVC, "startup recovery: daily-maintenance complete", result);
            } finally {
              await closeBrowser();
            }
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
        break;
      }

      default:
        break;
    }
  }
}

export async function startCronScheduler(): Promise<void> {
  await ensureConfigDefaults();
  await appCache.refresh();
  const { cronConfig } = appCache.get();

  // ── 1. daily-maintenance: full nightly sweep (02:00 VN) ──────────────────────
  // Replaces the former cron-sync-patients (was 02:00) + cron-daily-maintenance (was 03:00).
  // Phase 0: mismatch refresh + client sync; Phase 1–4: DB repair, resync, gap scan, orphan cleanup.
  cron.schedule("0 19 * * *", () => {
    const job: JobName = "cron-daily-maintenance";
    tryAcquireCrawler(job, "cron_daily_maintenance").then((ok) => {
      if (!ok) return;
      const startedAt = new Date();
      let capturedSummary: Record<string, unknown> | undefined;
      runService("cron:daily-maintenance", async () => {
        const ctx  = await getBrowserContext();
        const page = await getLoggedInPage(ctx);
        try {
          const result = await runDailyMaintenance(page, ctx);
          logger.info(SVC, "daily-maintenance complete", result);
          capturedSummary = result as unknown as Record<string, unknown>;
        } finally {
          await closeBrowser();
        }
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
  });

  // ── 2. medicines-sync: daily catalog scrape (04:00 VN = 21:00 UTC) ──────────
  cron.schedule("0 21 * * *", () => {
    const job: JobName = "cron-medicines-sync";
    tryAcquireCrawler(job, "cron_medicines_sync").then((ok) => {
      if (!ok) return;
      const startedAt = new Date();
      let capturedSummary: Record<string, unknown> | undefined;
      runService("cron:medicines-sync", async () => {
        const ctx  = await getBrowserContext();
        const page = await getLoggedInPage(ctx);
        try {
          const result = await syncMedicinesFromList(page);
          logger.info(SVC, "medicines-sync complete", result);
          capturedSummary = result as unknown as Record<string, unknown>;
        } finally {
          await closeBrowser();
        }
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
  });

  // ── 3. prescription-refresh: frequent incremental DT sync ─────────────────
  const pollMs = cronConfig.incrementalPrescriptionRefreshIntervalMinutes * 60 * 1000;
  setInterval(() => {
    const job: JobName = "cron-incremental-prescription-refresh";
    tryAcquireCrawler(job, "cron_incremental_prescription_refresh").then((ok) => {
      if (!ok) return;
      const startedAt = new Date();
      let capturedSummary: Record<string, unknown> | undefined;
      runService("cron:incremental-prescription-refresh", async () => {
        const notifEnabled = await isEnabled("workflow_prescription_notification_enabled");
        const summary = await runIncrementalPrescriptionRefresh({ enabled: notifEnabled });
        logger.info(SVC, "incremental-prescription-refresh complete", summary);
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
  }, pollMs);

  // ── 3. reminder-check: due appointment reminders (default every 5 min) ──────
  cron.schedule(cronConfig.reminderCheckSchedule, () => {
    const job: JobName = "cron-reminder-check";
    tryAcquire(job, "cron_reminder_check").then((ok) => {
      if (!ok) return;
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
  });

  // ── 4. post-exam-check: due post-examination follow-ups (default every 5 min)
  cron.schedule(cronConfig.postExamCheckSchedule, () => {
    const job: JobName = "cron-post-exam-check";
    tryAcquire(job, "cron_post_exam_check").then((ok) => {
      if (!ok) return;
      const startedAt = new Date();
      let capturedSummary: Record<string, unknown> | undefined;
      runService("cron:post-exam-check", async () => {
        const enabled = await isEnabled("workflow_post_exam_enabled");
        const summary = await runPendingPostCheckups({ enabled });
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
  });

  // ── 5. admin-digest: daily admin summary ──────────────────────────────────
  cron.schedule(cronConfig.adminDigestSchedule, () => {
    const job: JobName = "cron-admin-digest";
    tryAcquire(job, "cron_admin_digest").then((ok) => {
      if (!ok) return;
      const startedAt = new Date();
      runService("cron:admin-digest", async () => {
        // TODO: implement admin digest logic
        logger.info(SVC, "admin-digest: stub — not yet implemented");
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
  });

  // ── 6. zalo-token-refresh: proactive token rotation (every 4h) ──────────────
  // 25h access-token validity; 4h cron gives ~6 retry slots before expiry.
  cron.schedule("0 */4 * * *", () => {
    const job: JobName = "cron-zalo-token-refresh";
    tryAcquire(job, "cron_zalo_token_refresh").then((ok) => {
      if (!ok) return;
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
  });

  logger.info(SVC, "scheduler started", {
    dailyMaintenanceSchedule: "0 19 * * * (02:00 VN) — patient sweep + DB repair",
    reminderCheckSchedule: cronConfig.reminderCheckSchedule,
    postExamCheckSchedule: cronConfig.postExamCheckSchedule,
    adminDigestSchedule:   cronConfig.adminDigestSchedule,
    zaloTokenRefresh:      "0 */4 * * * — proactive token rotation (every 4h)",
  });

  // ── Startup recovery: re-run stale jobs immediately if server was down ─────
  await checkAndRecoverOnStartup();
}
