/**
 * cron/scheduler.ts — Register and start background cron jobs.
 *
 * Two job types:
 *   heavy  daily at 02:00 VN (default) — refresh last N days of patients + sync clients
 *   light  every 5 min (default)       — poll vietmis activity tab for new prescriptions
 *
 * Schedules and intervals are loaded from appCache (which merges DB overrides from clinic_config).
 * An in-memory Set prevents the same job from running concurrently with itself.
 *
 * Heavy jobs: skip silently if already running (log warning).
 * Light jobs: skip silently if already running (no log — expected at startup).
 */

import cron from "node-cron";
import { appCache }                         from "../../shared/cache-file";
import { runService }                       from "../../shared/runner";
import { logger }                           from "../../shared/logger";
import { crawlerRefreshPatientsForDays }    from "../crawler/refresh-patients";
import { syncClientsFromVietmis }           from "../sync/clients";
import { checkAndProcessNewActivities }     from "./activities";
import type { JobName }                     from "../../shared/schema";

const SVC = "cron";

const runningJobs = new Set<JobName>();

export async function startCronScheduler(): Promise<void> {
  await appCache.refresh();
  const cache = appCache.get();
  const { cronConfig } = cache;

  // ── Heavy: daily patient refresh ────────────────────────────────────────────
  cron.schedule(cronConfig.heavySchedule, () => {
    const jobName: JobName = "cron-heavy-patient-refresh";

    if (runningJobs.has(jobName)) {
      logger.warn(SVC, "heavy job already running — skipping this trigger");
      return;
    }

    runningJobs.add(jobName);

    runService("cron:heavy-patient-refresh", async () => {
      const refreshResult = await crawlerRefreshPatientsForDays(cronConfig.heavyDaysLookback);
      logger.info(SVC, "heavy crawl complete", refreshResult);

      const syncResult = await syncClientsFromVietmis();
      logger.info(SVC, "heavy sync complete", syncResult);

      await appCache.patch((c) => {
        c.jobs["cron-heavy-patient-refresh"].lastRunAt  = new Date().toISOString();
        c.jobs["cron-heavy-patient-refresh"].lastStatus = "ok";
      });
    }).finally(() => {
      runningJobs.delete(jobName);
    });
  });

  // ── Light: activity poll ─────────────────────────────────────────────────────
  const lightMs = cronConfig.lightIntervalMinutes * 60 * 1000;

  setInterval(() => {
    const jobName: JobName = "cron-light-activities";

    if (runningJobs.has(jobName)) return;  // already running — skip silently

    runningJobs.add(jobName);

    runService("cron:light-activities", () => checkAndProcessNewActivities())
      .finally(() => {
        runningJobs.delete(jobName);
      });
  }, lightMs);

  logger.info(SVC, "scheduler started", {
    heavySchedule:        cronConfig.heavySchedule,
    lightIntervalMinutes: cronConfig.lightIntervalMinutes,
  });
}
