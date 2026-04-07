/**
 * cron/scheduler.ts — Register and start all background cron jobs.
 *
 * Six job types:
 *   sync-patients        daily (default 02:00 VN) — capped full patient+prescription crawl → sync clients
 *   prescription-refresh every N min (default 5) — incremental DT refresh from prescription list pages
 *   daily-maintenance    daily (default 03:00 VN) — DB gap repair + full vietmis gap detection
 *   reminder-check       daily (default 15:00 VN) — send scheduled Zalo reminders
 *   post-exam-check      daily (default 16:00 VN) — send post-examination follow-ups
 *   admin-digest         daily (default 14:00 VN) — send admin summary message
 *
 * Schedules loaded from appCache (merges clinic_config DB overrides) at startup.
 * Per-job enabled toggles are read from clinic_config on EACH tick — toggle without restart.
 * An in-memory lock prevents crawler jobs from overlapping heavy/light execution.
 */

import cron from "node-cron";
import fs   from "fs/promises";
import path from "path";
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
  runPendingAppointmentReminders,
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
import type { ClinicConfigKey, JobName } from "../../shared/schema";

const SVC = "cron";

const lockState = createSchedulerLockState();

const CONFIG_FILE = path.resolve(__dirname, "../../../../config/clinic-config.prod.json");

/**
 * Seed any missing cron config keys from clinic-config.prod.json.
 * Uses ON CONFLICT DO NOTHING — existing DB values are never overwritten.
 * This ensures NocoDB always shows every key, ready to edit.
 */
async function ensureConfigDefaults(): Promise<void> {
  let entries: Record<string, unknown>;
  try {
    const raw = await fs.readFile(CONFIG_FILE, "utf-8");
    entries = JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    logger.warn(SVC, "could not read clinic-config.prod.json — skipping config seed", { err: String(err) });
    return;
  }

  try {
    for (const [key, value] of Object.entries(entries)) {
      if (key.startsWith("_")) continue;
      const serialized = typeof value === "string" ? value : JSON.stringify(value);
      await query(
        `INSERT INTO clinic_config (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO NOTHING`,
        [key, serialized],
      );
    }
    logger.info(SVC, "config defaults ensured", { file: CONFIG_FILE });
  } catch (err) {
    logger.warn(SVC, "could not seed config defaults — continuing with in-memory defaults", { err: String(err) });
  }
}

/** Read per-job enabled flag from clinic_config. Defaults to true if key is missing.
 *  Supports both JSON struct format {"enabled": bool} and legacy plain "true"/"false" strings. */
async function isEnabled(key: ClinicConfigKey): Promise<boolean> {
  try {
    const res = await query<{ value: string }>(
      "SELECT value FROM clinic_config WHERE key = $1",
      [key],
    );
    const raw = res.rows[0]?.value;
    if (!raw) return true;  // missing key → enabled
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed !== null && typeof parsed === "object" && "enabled" in parsed) {
        return (parsed as { enabled: boolean }).enabled !== false;
      }
    } catch { /* not JSON — fall through to legacy check */ }
    return raw !== "false";  // legacy plain-string format
  } catch {
    return true;  // DB error → default enabled
  }
}

/** Guard: skip if job already running OR disabled in DB. Returns true if job should run. */
async function tryAcquire(jobName: JobName, enabledKey: ClinicConfigKey): Promise<boolean> {
  if (!(await isEnabled(enabledKey))) {
    logger.info(SVC, `${jobName} is disabled — skipping`);
    return false;
  }
  return tryAcquireJob(lockState, jobName);
}

async function tryAcquireCrawler(jobName: JobName, enabledKey: ClinicConfigKey): Promise<boolean> {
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

      case "cron-daily-maintenance": {
        tryAcquireCrawler(job, "cron_daily_maintenance_config").then((ok) => {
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
    tryAcquireCrawler(job, "cron_daily_maintenance_config").then((ok) => {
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
        const summary = await runIncrementalPrescriptionRefresh();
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

  // ── 3. reminder-check: daily Zalo appointment reminders (06:00 VN) ───────────
  cron.schedule(cronConfig.reminderCheckSchedule, () => {
    const job: JobName = "cron-reminder-check";
    tryAcquire(job, "cron_reminder_check").then((ok) => {
      if (!ok) return;
      const startedAt = new Date();
      let capturedSummary: Record<string, unknown> | undefined;
      runService("cron:reminder-check", async () => {
        const summary = await runPendingAppointmentReminders();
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

  // ── 4. post-exam-check: daily post-examination follow-ups (19:00 VN) ─────────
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

  // ── 6. zalo-token-refresh: proactive token rotation (every 20h) ─────────────
  cron.schedule("0 */20 * * *", () => {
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
    zaloTokenRefresh:      "0 */20 * * * — proactive token rotation",
  });

  // ── Startup recovery: re-run stale jobs immediately if server was down ─────
  await checkAndRecoverOnStartup();
}
