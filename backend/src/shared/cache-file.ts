/**
 * cache-file.ts — Persistent local JSON file cache for cron schedule config.
 *
 * Stores schedule overrides in CACHE_DIR/app-cache.json.
 * Mount CACHE_DIR as a Docker volume so config survives container restarts.
 * TODO: add named volume to docker-compose.yml when schedule config is finalized.
 *
 * Scope: cron schedule overrides ONLY.
 * Job state (last run, activity cursor) lives in the DB (clinic_config table).
 * Workflow state (patient pipeline progress) lives in patient_workflows table.
 *
 * Usage:
 *   await appCache.refresh();   // on startup — load file + merge DB overrides
 *   appCache.get()              // synchronous read after load
 */

import fs from "fs/promises";
import path from "path";
import { query } from "../db/client";
import { config } from "./config";
import { logger } from "./logger";
import type { ClinicConfigKey } from "./schema";

const SVC  = "cache-file";
const FILE = path.join(config.cache.dir, "app-cache.json");

// ── Defaults ──────────────────────────────────────────────────────────────────

const CRON_DEFAULTS = {
  syncPatientsSchedule:  "0 19 * * *",   // 02:00 Vietnam time (UTC+7)
  incrementalPrescriptionRefreshIntervalMinutes: 5,
  reminderCheckSchedule: "0 8 * * *",    // 15:00 Vietnam time
  postExamCheckSchedule: "0 9 * * *",    // 16:00 Vietnam time
  adminDigestSchedule:   "0 7 * * *",    // 14:00 Vietnam time
};

// ── Types ─────────────────────────────────────────────────────────────────────

export type AppCache = {
  cronConfig: {
    syncPatientsSchedule: string;   // cron expr for daily patient mismatch refresh
    incrementalPrescriptionRefreshIntervalMinutes: number; // polling interval for incremental DT refresh
    reminderCheckSchedule: string;  // cron expr for reminder check job
    postExamCheckSchedule: string;  // cron expr for post-exam follow-up job
    adminDigestSchedule: string;    // cron expr for admin digest job
  };
};

const DEFAULT_CACHE: AppCache = {
  cronConfig: { ...CRON_DEFAULTS },
};

// ── Store ─────────────────────────────────────────────────────────────────────

class AppCacheStore {
  private data: AppCache | null = null;

  /**
   * Load cache file from disk. Falls back to defaults if file is missing or corrupt.
   * Then re-reads schedule keys from clinic_config DB and merges overrides.
   * Call once at startup, then use get() for all runtime access.
   */
  async refresh(): Promise<void> {
    // 1. Read from file (or start with defaults)
    let fromFile: AppCache = structuredClone(DEFAULT_CACHE);
    try {
      await fs.mkdir(path.dirname(FILE), { recursive: true });
      const raw = await fs.readFile(FILE, "utf-8");
      const parsed = JSON.parse(raw) as Partial<AppCache>;
      fromFile = {
        cronConfig: { ...DEFAULT_CACHE.cronConfig, ...(parsed.cronConfig ?? {}) },
      };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn(SVC, "cache file unreadable — using defaults", { err: String(err) });
      }
    }

    // 2. Merge schedule overrides from clinic_config
    try {
      const rows = await query<{ key: string; value: string }>(
        `SELECT key, value FROM clinic_config
         WHERE key IN ($1, $2, $3, $4)`,
        [
          "cron_sync_patients"                    satisfies ClinicConfigKey,
          "cron_incremental_prescription_refresh" satisfies ClinicConfigKey,
          "cron_reminder_check"                   satisfies ClinicConfigKey,
          "cron_post_exam_check"                  satisfies ClinicConfigKey,
        ],
      );
      for (const row of rows.rows) {
        const v = row.value;
        if (!v) continue;

        let parsed: unknown = v;
        try { parsed = JSON.parse(v); } catch { /* not JSON */ }
        if (parsed === null || typeof parsed !== "object") continue;

        const obj = parsed as Record<string, unknown>;
        const cronExpr  = typeof obj.cron    === "string" ? obj.cron    : null;
        const minutesVal = typeof obj.minutes === "number" ? obj.minutes : NaN;

        if (row.key === "cron_sync_patients"   && cronExpr) fromFile.cronConfig.syncPatientsSchedule  = cronExpr;
        if (row.key === "cron_reminder_check"  && cronExpr) fromFile.cronConfig.reminderCheckSchedule = cronExpr;
        if (row.key === "cron_post_exam_check" && cronExpr) fromFile.cronConfig.postExamCheckSchedule = cronExpr;
        if (row.key === "cron_incremental_prescription_refresh" && !isNaN(minutesVal) && minutesVal > 0) {
          fromFile.cronConfig.incrementalPrescriptionRefreshIntervalMinutes = minutesVal;
        }
      }
    } catch (err) {
      logger.warn(SVC, "could not read schedule config from DB — using file/defaults", { err: String(err) });
    }

    this.data = fromFile;
    await this._save();
    logger.info(SVC, "cache loaded", { file: FILE, cronConfig: fromFile.cronConfig });
  }

  /**
   * Returns the current in-memory cache. Throws if refresh() has not been called.
   */
  get(): AppCache {
    if (!this.data) throw new Error("[cache-file] appCache.refresh() must be called before get()");
    return this.data;
  }

  private async _save(): Promise<void> {
    const tmp = FILE + ".tmp";
    try {
      await fs.mkdir(path.dirname(FILE), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(this.data, null, 2), "utf-8");
      await fs.rename(tmp, FILE);
    } catch (err) {
      logger.error(SVC, "failed to save cache file", { err: String(err) });
    }
  }
}

export const appCache = new AppCacheStore();
