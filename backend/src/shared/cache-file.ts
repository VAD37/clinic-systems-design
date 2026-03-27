/**
 * cache-file.ts — Persistent local JSON file cache.
 *
 * Stores cron job state and config overrides in CACHE_DIR/app-cache.json.
 * Mount CACHE_DIR as a Docker volume so state survives container restarts.
 *
 * Separation from config.ts:
 *   config.ts     = static env-var values (read-only, never changes at runtime)
 *   cache-file.ts = dynamic state (last job run times, last seen activity code, DB-sourced overrides)
 *
 * Usage:
 *   await appCache.refresh();   // on startup — load file + merge DB overrides
 *   appCache.get()              // synchronous read after load
 *   await appCache.patch(c => { c.jobs["cron-light-activities"].lastRunAt = ... })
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
  heavySchedule:        "0 19 * * *",  // 02:00 Vietnam time (UTC+7)
  heavyDaysLookback:    3,
  lightIntervalMinutes: 5,
};

// ── Types ─────────────────────────────────────────────────────────────────────

export type JobCacheStatus = "ok" | "error" | "skipped";

export type AppCache = {
  cronConfig: {
    heavySchedule:        string;   // cron expression for heavy job
    heavyDaysLookback:    number;   // how many days back to recheck patients
    lightIntervalMinutes: number;   // polling interval for light job (minutes)
  };
  jobs: {
    "cron-heavy-patient-refresh": {
      lastRunAt:  string | null;
      lastStatus: JobCacheStatus;
    };
    "cron-light-activities": {
      lastRunAt:            string | null;
      lastStatus:           JobCacheStatus;
      lastSeenActivityCode: string | null;  // latest DT... seen in activities tab
    };
  };
};

const DEFAULT_CACHE: AppCache = {
  cronConfig: { ...CRON_DEFAULTS },
  jobs: {
    "cron-heavy-patient-refresh": { lastRunAt: null, lastStatus: "skipped" },
    "cron-light-activities":      { lastRunAt: null, lastStatus: "skipped", lastSeenActivityCode: null },
  },
};

// ── Store ─────────────────────────────────────────────────────────────────────

class AppCacheStore {
  private data: AppCache | null = null;

  /**
   * Load cache file from disk. Falls back to defaults if file is missing or corrupt.
   * Then re-reads cron config keys from clinic_config DB and merges overrides.
   * Call once at startup, then use get() / patch() for all runtime access.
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
        jobs: {
          "cron-heavy-patient-refresh": {
            ...DEFAULT_CACHE.jobs["cron-heavy-patient-refresh"],
            ...(parsed.jobs?.["cron-heavy-patient-refresh"] ?? {}),
          },
          "cron-light-activities": {
            ...DEFAULT_CACHE.jobs["cron-light-activities"],
            ...(parsed.jobs?.["cron-light-activities"] ?? {}),
          },
        },
      };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        logger.warn(SVC, "cache file unreadable — using defaults", { err: String(err) });
      }
    }

    // 2. Merge DB overrides from clinic_config
    try {
      const rows = await query<{ key: string; value: unknown }>(
        `SELECT key, value FROM clinic_config
         WHERE key IN ($1, $2, $3)`,
        [
          "cron_heavy_schedule" satisfies ClinicConfigKey,
          "cron_heavy_days_lookback" satisfies ClinicConfigKey,
          "cron_light_interval_minutes" satisfies ClinicConfigKey,
        ],
      );
      for (const row of rows.rows) {
        if (row.key === "cron_heavy_schedule" && typeof row.value === "string") {
          fromFile.cronConfig.heavySchedule = row.value;
        }
        if (row.key === "cron_heavy_days_lookback" && typeof row.value === "number") {
          fromFile.cronConfig.heavyDaysLookback = row.value;
        }
        if (row.key === "cron_light_interval_minutes" && typeof row.value === "number") {
          fromFile.cronConfig.lightIntervalMinutes = row.value;
        }
      }
    } catch (err) {
      logger.warn(SVC, "could not read cron config from DB — using file/defaults", { err: String(err) });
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

  /**
   * Mutate the cache and persist atomically.
   * Usage: await appCache.patch(c => { c.jobs["cron-light-activities"].lastRunAt = new Date().toISOString(); })
   */
  async patch(fn: (cache: AppCache) => void): Promise<void> {
    if (!this.data) throw new Error("[cache-file] appCache.refresh() must be called before patch()");
    fn(this.data);
    await this._save();
  }

  private async _save(): Promise<void> {
    const tmp = FILE + ".tmp";
    try {
      await fs.mkdir(path.dirname(FILE), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(this.data, null, 2), "utf-8");
      await fs.rename(tmp, FILE);  // atomic on same filesystem
    } catch (err) {
      logger.error(SVC, "failed to save cache file", { err: String(err) });
    }
  }
}

export const appCache = new AppCacheStore();
