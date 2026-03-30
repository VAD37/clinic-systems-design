/**
 * cron/config.ts — Typed cron job definitions.
 *
 * Default schedules/intervals are defined here.
 * Runtime overrides are loaded from clinic_config DB via appCache.refresh().
 */

import type { JobName } from "../../shared/schema";

export type JobKind = "heavy" | "light";

export type CronJobDef = {
  name:              JobName;
  kind:              JobKind;
  defaultSchedule:   string;   // heavy: cron expression (used if no DB override)
  defaultIntervalMs: number;   // light: polling interval in ms (used if no DB override)
  description:       string;
};

export const CRON_JOBS: CronJobDef[] = [
  {
    name:              "cron-sync-patients",
    kind:              "heavy",
    defaultSchedule:   "0 19 * * *",    // 02:00 Vietnam time (UTC+7 = UTC 19:00 prev day)
    defaultIntervalMs: 0,
    description:       "Recheck last N days of patients from vietmis + sync to clients table",
  },
  {
    name:              "cron-incremental-prescription-refresh",
    kind:              "light",
    defaultSchedule:   "",
    defaultIntervalMs: 5 * 60 * 1000,   // 5 minutes
    description:       "Incremental refresh of newly created prescriptions from vietmis prescription list pages",
  },
];
