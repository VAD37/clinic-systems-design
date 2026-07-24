/**
 * @ai-generated
 * Author intent: idempotent DB init runner — creates schema + seeds data, then prints
 * a human-readable verification summary so you can confirm NocoDB is showing correct tables.
 * Run once before first use: npm run db:init
 * Plan: Sub-project A — DB Infrastructure + Playwright Scout (2026-03-21)
 */

import { readFileSync } from "fs";
import { join }        from "path";
import { Client }      from "pg";
import { config }      from "../shared/config.js";
import { getPool, closePool } from "./client.js";
import { nocoSync }           from "./noco-sync.js";
import { ensureBucket }       from "../services/db-sync/minio.js";
import type { ClinicSettingKey } from "../shared/schema.js";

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

// ── ensureReaderUser ─────────────────────────────────────────────────────
// Creates clinic_api (SELECT-only) if it doesn't exist.
// Requires DB_API_PASSWORD env var. Skips silently when not set (dev environments).
// Safe: password comes from a trusted operator-controlled env var, not user input.
async function ensureReaderUser(pool: import("pg").Pool): Promise<void> {
  const dbName = config.db.name;
  const password = config.db.apiPassword();

  if (!password) {
    console.log("[db:init] DB_API_PASSWORD not set — skipping clinic_api setup");
    return;
  }

  // Check existence before CREATE to stay idempotent without DDL errors
  const exists = await pool.query<{ exists: boolean }>(
    "SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1",
    ["clinic_api"],
  );

  if ((exists.rowCount ?? 0) === 0) {
    // Operator-supplied password — escape embedded single-quotes for SQL literal safety
    const safePw = password.replace(/'/g, "''");
    await pool.query(`CREATE USER clinic_api WITH PASSWORD '${safePw}'`);
    console.log("[db:init] clinic_api user created ✓");
  } else {
    console.log("[db:init] clinic_api user already exists ✓");
  }

  // Idempotent grants — safe to run on every db:init
  await pool.query(`GRANT CONNECT ON DATABASE "${dbName}" TO clinic_api`);
  await pool.query(`GRANT USAGE ON SCHEMA public TO clinic_api`);
  await pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO clinic_api`);
  await pool.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO clinic_api`,
  );
  // Write access for API-owned tables only
  await pool.query(`GRANT INSERT, UPDATE ON miniapp_appointments TO clinic_api`);
  await pool.query(`GRANT INSERT, UPDATE ON zalo_contacts TO clinic_api`);
  await pool.query(`GRANT INSERT ON zalo_messages TO clinic_api`);
  // Severity sink: backend-api (running as clinic_api) forwards warn/error log lines
  // into ops_log via setDbLogger(insertOpsLog). clinic_api has USAGE-but-no-CREATE on
  // schema public, so it can never own/create ops_log — the owner creates it during
  // db:init and we grant INSERT here (least-privilege: INSERT only, no CREATE). Without
  // this grant the sink's INSERT is denied and silently swallowed. See BUG #4 and
  // shared/db/ops-log.ts (ensureOpsLogTable now skips CREATE when the table exists).
  await pool.query(`GRANT INSERT ON ops_log TO clinic_api`);
  // Health alert dedup: backend-api (running as clinic_api) reconciles alert_state every
  // ~15 min — SELECT prior state, INSERT/UPDATE (ON CONFLICT) currently-down checks, DELETE
  // recovered ones. Without these grants reconcileAlerts throws and dedup fails OPEN
  // (raw-down alerting every run → email spam). alert_state has a TEXT PK (no serial), so
  // no sequence grant. Also re-applied on scheduler boot (grantAlertStateSink) because
  // make prod-deploy skips db:init. Same least-privilege pattern as ops_log above.
  await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON alert_state TO clinic_api`);
  // Booking producer path: backend-api (running as clinic_api) enqueues the mini-app
  // booking's scheduleConfirm + admin_notify rows into outbox_messages IN THE SAME
  // TRANSACTION as the miniapp_appointments upsert (Invariant 7 — shared/db/booking.ts
  // insertAppointmentWithConfirms, driven by index-api.ts POST /api/v1/appointments).
  // Without this grant the whole booking transaction aborts on the outbox INSERT and
  // every mini-app booking returns 500. clinic_api only PRODUCES here (INSERT ... ON
  // CONFLICT (dedup_key) DO NOTHING — no UPDATE privilege needed); the scheduler, which
  // owns the table, claims/updates/reaps rows. outbox_messages is created by schema.sql
  // section 8c during step 1 above, so this GRANT always resolves on a fresh db:init.
  await pool.query(`GRANT INSERT ON outbox_messages TO clinic_api`);
  // Sequence access — required for INSERT on tables with serial/auto-increment columns
  await pool.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO clinic_api`);
  await pool.query(
    `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO clinic_api`,
  );
  console.log("[db:init] clinic_api grants applied ✓");
}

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

  // ── 1b. Seed clinic_config defaults from seed-data.json ──────────────────
  // Same source of truth used by db:sync-config and scheduler ensureConfigDefaults.
  // ON CONFLICT DO NOTHING — operator-edited values are never overwritten.
  const SEED_FILE = join(__dirname, "../../config/seed-data.json");
  let seedData: { clinic_config: Record<string, unknown>; settings: Array<{ key_name: ClinicSettingKey; enabled: boolean; description: string }> };
  try {
    const raw = readFileSync(SEED_FILE, "utf-8");
    seedData  = JSON.parse(raw) as typeof seedData;
  } catch (err: unknown) {
    console.error("[db:init] could not read seed-data.json:", String(err));
    process.exit(1);
  }

  try {
    for (const [key, value] of Object.entries(seedData.clinic_config)) {
      const serialized = typeof value === "string" ? value : JSON.stringify(value);
      await pool.query(
        `INSERT INTO clinic_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
        [key, serialized],
      );
    }
    console.log("[db:init] clinic_config defaults seeded ✓");
  } catch (err: unknown) {
    console.warn("[db:init] could not seed clinic_config defaults:", String(err));
  }

  // ── 1c. Seed settings defaults (boolean feature toggles) ─────────────────
  // ON CONFLICT DO NOTHING — nurse/agent-toggled values are never overwritten.
  try {
    for (const row of seedData.settings) {
      await pool.query(
        `INSERT INTO settings (key_name, enabled, description) VALUES ($1, $2, $3) ON CONFLICT (key_name) DO NOTHING`,
        [row.key_name, row.enabled, row.description],
      );
    }
    console.log("[db:init] settings defaults seeded ✓");
  } catch (err: unknown) {
    console.warn("[db:init] could not seed settings defaults:", String(err));
  }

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

  // ── 5. Ensure clinic_api read-only user ────────────────────────────────
  try {
    await ensureReaderUser(pool);
  } catch (err: unknown) {
    console.warn("[db:init] could not create clinic_api user:", String(err));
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
