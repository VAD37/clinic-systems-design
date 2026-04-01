/**
 * sync-config.ts — Push local clinic-config.prod.json to the clinic_config DB table.
 *
 * Usage (from backend/):
 *   npm run db:sync-config             # upsert all keys
 *   npm run db:sync-config -- --dry-run  # preview without writing
 *
 * Rules:
 *   - String values  → stored as-is (plain TEXT)
 *   - Object/array/number/boolean values → stored as JSON.stringify (machine-readable)
 *   - null values are skipped (reserved rows, e.g. cron_last_seen_activity_code with { code: null })
 *     UNLESS the entire value field is a JSON object containing null (stored as JSON)
 *   - ON CONFLICT DO UPDATE — safe to run repeatedly; never deletes existing keys
 */

import path from "path";
import fs   from "fs/promises";
import { query, closePool } from "./client";
import { logger }      from "../shared/logger";
import type { ClinicConfigKey } from "../shared/schema";

const SVC         = "sync-config";
const CONFIG_FILE = path.resolve(__dirname, "../../config/clinic-config.prod.json");

type ConfigFileEntry = string | number | boolean | null | Record<string, unknown>;
type ConfigFile      = Record<string, ConfigFileEntry>;

function serialize(value: ConfigFileEntry): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

async function syncConfig(dryRun: boolean): Promise<void> {
  const raw     = await fs.readFile(CONFIG_FILE, "utf-8");
  const entries = JSON.parse(raw) as ConfigFile;

  const rows: Array<{ key: string; serialized: string }> = [];

  for (const [key, value] of Object.entries(entries)) {
    if (key.startsWith("_")) continue;   // skip _comment and any other meta keys
    rows.push({ key, serialized: serialize(value) });
  }

  logger.info(SVC, `${dryRun ? "[DRY RUN] " : ""}syncing ${rows.length} config keys`, { file: CONFIG_FILE });

  for (const { key, serialized } of rows) {
    if (dryRun) {
      process.stdout.write(`  ${key.padEnd(60)} → ${serialized}\n`);
      continue;
    }

    await query(
      `INSERT INTO clinic_config (key, value)
       VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE
         SET value      = EXCLUDED.value,
             updated_at = NOW()`,
      [key as ClinicConfigKey, serialized],
    );
    logger.info(SVC, `upserted: ${key}`, { value: serialized });
  }

  if (!dryRun) {
    logger.info(SVC, `done — ${rows.length} keys synced`);
  }
}

const dryRun = process.argv.includes("--dry-run");

syncConfig(dryRun)
  .catch((err) => {
    logger.error(SVC, "sync failed", { err: String(err) });
    process.exit(1);
  })
  .finally(() => closePool());
