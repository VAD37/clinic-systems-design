/**
 * Integration tests for the health alert_state dedup table permissions
 * (services/healthcheck/alert-state.ts).
 *
 * Regression guard for the prod bug where backend-api (clinic_api, USAGE-but-no-CREATE)
 * threw "permission denied for schema public" on every reconcileAlerts run, forcing the
 * fail-open path (raw-down alerting with no dedup → email every 15 min). Mirrors the
 * ops_log BUG #4 tests: existence-guarded ensure + a least-privilege role that is DENIED
 * CREATE yet can SELECT/INSERT/UPDATE/DELETE the pre-existing table via its grant.
 *
 * Needs Postgres (globalSetup applies schema.sql). If no DB is reachable this whole
 * project is skipped by the runner.
 */

import { describe, test, expect, beforeAll, afterEach, afterAll } from "vitest";
import { Client } from "pg";
import { query, closePool } from "../../setup/helpers";
import { config } from "../../../src/shared/config";
import { ensureAlertStateTable, grantAlertStateSink } from "../../../src/services/healthcheck/alert-state";

// Unique per test file run so we never collide with real alert rows.
const CHECK = `astest-${Date.now()}`;

async function cleanup(): Promise<void> {
  await query("DELETE FROM alert_state WHERE check_name = $1", [CHECK]);
}

describe("alert_state dedup permissions (DB)", () => {
  beforeAll(async () => {
    await ensureAlertStateTable(); // idempotent — schema.sql already created it
    await cleanup();
  });
  afterEach(cleanup);
  afterAll(async () => {
    await closePool();
  });

  test("ensureAlertStateTable is idempotent", async () => {
    await expect(ensureAlertStateTable()).resolves.toBeUndefined();
    await expect(ensureAlertStateTable()).resolves.toBeUndefined();
  });

  // The fix: with alert_state already present, ensureAlertStateTable must NOT run CREATE
  // (which a no-CREATE role like clinic_api can't) — it guards on existence and no-ops.
  test("ensureAlertStateTable no-ops (no throw) when alert_state already exists", async () => {
    const reg = await query<{ reg: string | null }>("SELECT to_regclass('public.alert_state') AS reg");
    expect(reg.rows[0]?.reg).not.toBeNull(); // table pre-exists (schema.sql / beforeAll)
    await expect(ensureAlertStateTable()).resolves.toBeUndefined();
  });

  // Boot-time grant heal (owner path): mirrors the table self-heal so a redeploy that
  // skips db:init still re-applies clinic_api's grants. Idempotent + safe whether or not
  // the clinic_api role exists in the test DB, so it must never throw.
  test("grantAlertStateSink no-ops when clinic_api absent, is idempotent when present", async () => {
    await expect(grantAlertStateSink()).resolves.toBeUndefined();
    await expect(grantAlertStateSink()).resolves.toBeUndefined();
  });

  // Root cause + fix under least privilege: a role with USAGE-but-no-CREATE on schema
  // public (exactly clinic_api) is DENIED `CREATE TABLE IF NOT EXISTS alert_state` even
  // though the table exists — the pre-fix failure that broke dedup — yet, with the
  // existence guard + the granted SELECT/INSERT/UPDATE/DELETE, it can run the full
  // reconcile cycle. Best-effort: skipped when the test DB owner can't manage roles.
  test("a no-CREATE role is denied CREATE but can reconcile the pre-existing alert_state", async (ctx) => {
    const ROLE = "alertstate_restricted_test";
    const ROLE_PW = "restricted_test_pw";
    let created = false;
    try {
      await query(`DROP ROLE IF EXISTS ${ROLE}`);
      await query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PW}'`);
      created = true;
      await query(`GRANT CONNECT ON DATABASE "${config.db.name}" TO ${ROLE}`);
      await query(`GRANT USAGE ON SCHEMA public TO ${ROLE}`); // USAGE only — NO CREATE (like clinic_api)
      await query(`GRANT SELECT, INSERT, UPDATE, DELETE ON alert_state TO ${ROLE}`);
    } catch {
      if (created) {
        try { await query(`DROP OWNED BY ${ROLE}`); } catch { /* ignore */ }
        try { await query(`DROP ROLE IF EXISTS ${ROLE}`); } catch { /* ignore */ }
      }
      ctx.skip(); // insufficient privilege to manage roles here — skip honestly
      return;
    }

    const client = new Client({
      host: config.db.host,
      port: config.db.port,
      database: config.db.name,
      user: ROLE,
      password: ROLE_PW,
      connectionTimeoutMillis: 5_000,
    });
    try {
      await client.connect();

      // (a) The pre-fix bug: CREATE TABLE IF NOT EXISTS is rejected for a no-CREATE role
      // even when the table already exists (the schema ACL check fires first).
      await expect(
        client.query(`CREATE TABLE IF NOT EXISTS alert_state (check_name text primary key)`),
      ).rejects.toThrow(/permission denied/i);

      // (b) The fix path: existence guard sees the table; the full reconcile cycle
      // (INSERT … ON CONFLICT DO UPDATE, SELECT, DELETE) succeeds under least privilege.
      await client.query(
        `INSERT INTO alert_state (check_name, severity, detail, last_alerted_at, updated_at)
         VALUES ($1, 'down', 'boom', now(), now())
         ON CONFLICT (check_name) DO UPDATE SET detail = EXCLUDED.detail, updated_at = now()`,
        [CHECK],
      );
      const sel = await client.query<{ check_name: string }>(
        `SELECT check_name FROM alert_state WHERE check_name = $1`,
        [CHECK],
      );
      expect(sel.rows.map((r) => r.check_name)).toEqual([CHECK]);
      const del = await client.query(`DELETE FROM alert_state WHERE check_name = $1`, [CHECK]);
      expect(del.rowCount).toBe(1);
    } finally {
      await client.end();
      try { await query(`DROP OWNED BY ${ROLE}`); } catch { /* ignore */ }
      try { await query(`DROP ROLE IF EXISTS ${ROLE}`); } catch { /* ignore */ }
    }
  });
});
