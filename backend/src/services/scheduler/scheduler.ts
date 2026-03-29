/**
 * cron/scheduler.ts — Register and start all background cron jobs.
 *
 * Five job types:
 *   sync-patients      daily (default 02:00 VN) — full patient+prescription crawl → sync clients
 *   poll-new-patients  every N min (default 5)  — detect new prescriptions in activity tab
 *   reminder-check     daily (default 15:00 VN) — send scheduled Zalo reminders
 *   post-exam-check    daily (default 16:00 VN) — send post-examination follow-ups
 *   admin-digest       daily (default 14:00 VN) — send admin summary message
 *
 * Schedules loaded from appCache (merges clinic_config DB overrides) at startup.
 * Per-job enabled toggles are read from clinic_config on EACH tick — toggle without restart.
 * An in-memory Set prevents concurrent execution of the same job.
 */

import cron from "node-cron";
import { appCache }                      from "../../shared/cache-file";
import { runService }                    from "../../shared/runner";
import { logger }                        from "../../shared/logger";
import { query }                         from "../../db/client";
import { runFullRefresh, runIntegrityCheck } from "../crawler/index";
import { getBrowserContext, closeBrowser } from "../vietmis-crawler/browser";
import { getLoggedInPage }               from "../vietmis-crawler/auth";
import { syncClientsFromVietmis }        from "../db-sync/clients";
import { checkAndProcessNewActivities }  from "./activities";
import { runPostExamWorkflows }          from "../workflows/post-exam";
import type { ClinicConfigKey, JobName } from "../../shared/schema";

const SVC = "cron";

const runningJobs = new Set<JobName>();

/** Read per-job enabled flag from clinic_config. Defaults to true if key is missing. */
async function isEnabled(key: ClinicConfigKey): Promise<boolean> {
  try {
    const res = await query<{ value: unknown }>(
      "SELECT value FROM clinic_config WHERE key = $1",
      [key],
    );
    const val = res.rows[0]?.value;
    return val !== false;  // missing key → enabled; explicit false → disabled
  } catch {
    return true;  // DB error → default enabled
  }
}

/** Guard: skip if job already running OR disabled in DB. Returns true if job should run. */
async function tryAcquire(jobName: JobName, enabledKey: ClinicConfigKey): Promise<boolean> {
  if (runningJobs.has(jobName)) return false;
  if (!(await isEnabled(enabledKey))) {
    logger.info(SVC, `${jobName} is disabled — skipping`);
    return false;
  }
  runningJobs.add(jobName);
  return true;
}

export async function startCronScheduler(): Promise<void> {
  await appCache.refresh();
  const { cronConfig } = appCache.get();

  // ── 1. sync-patients: daily full crawl + client sync ──────────────────────
  cron.schedule(cronConfig.syncPatientsSchedule, () => {
    const job: JobName = "cron-sync-patients";
    tryAcquire(job, "cron_sync_patients_enabled").then((ok) => {
      if (!ok) return;
      runService("cron:sync-patients", async () => {
        const ctx  = await getBrowserContext();
        const page = await getLoggedInPage(ctx);
        try {
          const refreshResult = await runFullRefresh(page, ctx, 7);
          logger.info(SVC, "sync-patients crawl complete", refreshResult);
        } finally {
          await closeBrowser();
        }
        const syncResult = await syncClientsFromVietmis();
        logger.info(SVC, "sync-patients client sync complete", syncResult);
      }).finally(() => runningJobs.delete(job));
    });
  });

  // ── 1b. integrity-check: weekly full gap check ───────────────────────────────
  // Runs every Sunday at 03:00 VN (UTC 20:00 Saturday).
  // TODO: move schedule to appCache / clinic_config when schedule config is expanded.
  cron.schedule("0 20 * * 0", () => {
    const job: JobName = "cron-sync-patients";  // reuses sync-patients guard for now
    if (runningJobs.has(job)) return;
    runningJobs.add(job);
    runService("cron:integrity-check", async () => {
      const ctx  = await getBrowserContext();
      const page = await getLoggedInPage(ctx);
      try {
        const result = await runIntegrityCheck(page, ctx);
        logger.info(SVC, "integrity-check complete", result);
      } finally {
        await closeBrowser();
      }
    }).finally(() => runningJobs.delete(job));
  });

  // ── 2. poll-new-patients: frequent activity poll ───────────────────────────
  const pollMs = cronConfig.pollIntervalMinutes * 60 * 1000;
  setInterval(() => {
    const job: JobName = "cron-poll-new-patients";
    tryAcquire(job, "cron_poll_new_patients_enabled").then((ok) => {
      if (!ok) return;
      runService("cron:poll-new-patients", () => checkAndProcessNewActivities())
        .finally(() => runningJobs.delete(job));
    });
  }, pollMs);

  // ── 3. reminder-check: daily Zalo reminder sending ────────────────────────
  cron.schedule(cronConfig.reminderCheckSchedule, () => {
    const job: JobName = "cron-reminder-check";
    tryAcquire(job, "cron_reminder_check_enabled").then((ok) => {
      if (!ok) return;
      runService("cron:reminder-check", async () => {
        // TODO: implement Zalo reminder logic
        logger.info(SVC, "reminder-check: stub — not yet implemented");
      }).finally(() => runningJobs.delete(job));
    });
  });

  // ── 4. post-exam-check: daily post-examination follow-ups ─────────────────
  cron.schedule(cronConfig.postExamCheckSchedule, () => {
    const job: JobName = "cron-post-exam-check";
    tryAcquire(job, "cron_post_exam_check_enabled").then((ok) => {
      if (!ok) return;
      runService("cron:post-exam-check", () => runPostExamWorkflows())
        .finally(() => runningJobs.delete(job));
    });
  });

  // ── 5. admin-digest: daily admin summary ──────────────────────────────────
  cron.schedule(cronConfig.adminDigestSchedule, () => {
    const job: JobName = "cron-admin-digest";
    tryAcquire(job, "cron_admin_digest_enabled").then((ok) => {
      if (!ok) return;
      runService("cron:admin-digest", async () => {
        // TODO: implement admin digest logic
        logger.info(SVC, "admin-digest: stub — not yet implemented");
      }).finally(() => runningJobs.delete(job));
    });
  });

  logger.info(SVC, "scheduler started", {
    syncPatientsSchedule:  cronConfig.syncPatientsSchedule,
    pollIntervalMinutes:   cronConfig.pollIntervalMinutes,
    reminderCheckSchedule: cronConfig.reminderCheckSchedule,
    postExamCheckSchedule: cronConfig.postExamCheckSchedule,
    adminDigestSchedule:   cronConfig.adminDigestSchedule,
  });
}
