/**
 * @ai-generated
 * Author intent: idempotent DB init runner — creates schema + seeds data, then prints
 * a human-readable verification summary so you can confirm NocoDB is showing correct tables.
 * Run once before first use: npm run db:init
 * Plan: Sub-project A — DB Infrastructure + Playwright Scout (2026-03-21)
 */

import { readFileSync } from "fs";
import { join } from "path";
import { Client } from "pg";
import { config } from "../shared/config.js";
import { getPool, closePool } from "./client.js";
import { nocoSync } from "./noco-sync.js";
import { ensureBucket } from "../services/db-sync/minio.js";

// ── 0. Ensure the 'clinic' database exists ────────────────────────────────────
// Connects to the Postgres default admin DB so we can CREATE DATABASE if needed.
async function ensureClinicDatabase(): Promise<void> {
  const dbName = config.db.name;
  const client = new Client({
    host:     config.db.host,
    port:     config.db.port,
    database: "postgres",
    user:     config.db.user,
    password: config.db.password(),
    connectionTimeoutMillis: 5_000,
  });

  await client.connect();
  try {
    const res = await client.query<{ exists: boolean }>(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [dbName],
    );
    if (res.rowCount === 0) {
      // identifiers can't be parameterised — dbName comes from trusted config
      await client.query(`CREATE DATABASE "${dbName}"`);
      console.log(`[db:init] database "${dbName}" created ✓`);
    } else {
      console.log(`[db:init] database "${dbName}" already exists ✓`);
    }
  } finally {
    await client.end();
  }
}

const SCHEMA_FILE = join(__dirname, "schema.sql");

async function main(): Promise<void> {
  await ensureClinicDatabase();

  const pool = getPool();

  // ── 1. Run schema SQL ──────────────────────────────────────────────────────
  console.log("[db:init] reading schema from", SCHEMA_FILE);
  let sql: string;
  try {
    sql = readFileSync(SCHEMA_FILE, "utf-8");
  } catch (err: unknown) {
    console.error("[db:init] could not read schema.sql:", err);
    process.exit(1);
  }

  console.log("[db:init] applying schema...");
  try {
    await pool.query(sql);
  } catch (err: unknown) {
    console.error("[db:init] schema apply failed:", err);
    process.exit(1);
  }
  console.log("[db:init] schema applied ✓");

  // ── 2. Verify — list tables created in public schema ──────────────────────
  try {
    const tablesResult = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY table_name`
    );
    const tables = tablesResult.rows.map((r) => r.table_name);
    console.log(`\n[db:init] Tables in database (${tables.length}):`);
    for (const t of tables) {
      console.log("  ✓", t);
    }
  } catch (err: unknown) {
    console.error("[db:init] could not list tables:", err);
    process.exit(1);
  }

  // ── 3. Verify — print clinic_config seed rows ─────────────────────────────
  try {
    const configResult = await pool.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM clinic_config ORDER BY key`
    );
    console.log(`\n[db:init] clinic_config seed rows (${configResult.rowCount}):`);
    for (const row of configResult.rows) {
      console.log(`  ${row.key} = ${JSON.stringify(row.value)}`);
    }
  } catch (err: unknown) {
    console.error("[db:init] could not read clinic_config:", err);
    process.exit(1);
  }

  // ── 4. Ensure MinIO bucket exists with public-read policy ────────────────────
  try {
    await ensureBucket();
    console.log(`[db:init] MinIO bucket "${config.minio.bucket}" ready ✓`);
  } catch (err: unknown) {
    // MinIO may not be running in all dev environments — warn but don't abort
    console.warn("[db:init] MinIO not reachable — skipping bucket init:", String(err));
  }

  console.log("\n[db:init] Done.");

  // ── 5. Auto-sync NocoDB schema ─────────────────────────────────────────────
  await nocoSync();
}

main()
  .catch((err) => {
    console.error("[db:init] unexpected error:", err);
    process.exit(1);
  })
  .finally(() => closePool());
