/**
 * Integration tests for the ops_log severity sink (shared/db/ops-log.ts).
 *
 * Exercises real SQL against clinic_test: table self-create, warn/error insert vs
 * info drop, correlationId-in-meta round-trip, and the 30-day prune. Uses a unique
 * service tag per run so assertions don't collide with any pre-existing rows.
 *
 * Needs Postgres (globalSetup applies schema.sql). If no DB is reachable this whole
 * project is skipped by the runner.
 */

import { describe, test, expect, beforeAll, afterEach, afterAll } from "vitest";
import { Client } from "pg";
import { query, closePool } from "../../setup/helpers";
import { config } from "../../../src/shared/config";
import { ensureOpsLogTable, grantOpsLogSink, insertOpsLog, pruneOpsLog } from "../../../src/shared/db/ops-log";

// Unique per test file run so we never touch rows from other tests.
const SVC = `optest-${Date.now()}`;
const TS = new Date().toISOString();

async function cleanup(): Promise<void> {
  await query("DELETE FROM ops_log WHERE service = $1", [SVC]);
}

async function countRows(): Promise<number> {
  const res = await query<{ n: string }>("SELECT COUNT(*)::text AS n FROM ops_log WHERE service = $1", [SVC]);
  return Number(res.rows[0]?.n ?? 0);
}

describe("ops_log severity sink (DB)", () => {
  beforeAll(async () => {
    await ensureOpsLogTable(); // idempotent — schema.sql already created it
    await cleanup();
  });
  afterEach(cleanup);
  afterAll(async () => {
    await closePool();
  });

  test("ensureOpsLogTable is idempotent", async () => {
    await expect(ensureOpsLogTable()).resolves.toBeUndefined();
  });

  // BUG #4: with ops_log already present, ensureOpsLogTable must NOT run CREATE
  // (which a no-CREATE role like clinic_api can't) — it must guard on existence and
  // no-op, so the DB severity sink wires and an INSERT still lands.
  test("ensureOpsLogTable no-ops (no throw) when ops_log already exists, and insert still writes", async () => {
    const reg = await query<{ reg: string | null }>("SELECT to_regclass('public.ops_log') AS reg");
    expect(reg.rows[0]?.reg).not.toBeNull(); // table pre-exists (schema.sql / beforeAll)

    await expect(ensureOpsLogTable()).resolves.toBeUndefined();
    await expect(ensureOpsLogTable()).resolves.toBeUndefined();

    await insertOpsLog({ ts: TS, level: "error", service: SVC, message: "after-noop" });
    expect(await countRows()).toBe(1);
  });

  // BUG #4 (root cause + fix under least privilege): a role with USAGE-but-no-CREATE
  // on schema public (exactly clinic_api) is DENIED `CREATE TABLE IF NOT EXISTS
  // ops_log` even though the table exists — the pre-fix failure — yet, with the
  // existence guard + the granted INSERT, it can wire the sink and INSERT a row.
  // Best-effort: skipped when the test DB owner can't manage roles (don't fake a pass).
  test("a no-CREATE role is denied CREATE but can INSERT the pre-existing ops_log", async (ctx) => {
    const ROLE = "opslog_restricted_test";
    const ROLE_PW = "restricted_test_pw";
    let created = false;
    try {
      await query(`DROP ROLE IF EXISTS ${ROLE}`);
      await query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PW}'`);
      created = true;
      await query(`GRANT CONNECT ON DATABASE "${config.db.name}" TO ${ROLE}`);
      await query(`GRANT USAGE ON SCHEMA public TO ${ROLE}`); // USAGE only — NO CREATE (like clinic_api)
      await query(`GRANT INSERT ON ops_log TO ${ROLE}`);
      await query(`GRANT USAGE, SELECT ON SEQUENCE ops_log_id_seq TO ${ROLE}`);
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

      // (a) The pre-fix bug: CREATE TABLE IF NOT EXISTS is rejected for a no-CREATE
      // role even when the table already exists (the schema ACL check fires first).
      await expect(
        client.query(`CREATE TABLE IF NOT EXISTS ops_log (id bigserial primary key)`),
      ).rejects.toThrow(/permission denied/i);

      // (b) The fix path: existence guard sees the table, INSERT succeeds under least privilege.
      const seen = await client.query<{ reg: string | null }>(
        `SELECT to_regclass('public.ops_log') AS reg`,
      );
      expect(seen.rows[0]?.reg).not.toBeNull();
      await client.query(
        `INSERT INTO ops_log (ts, level, service, msg, meta)
         VALUES (now(), 'error', $1, 'restricted-insert', NULL)`,
        [SVC],
      );
    } finally {
      await client.end();
      try { await query(`DROP OWNED BY ${ROLE}`); } catch { /* ignore */ }
      try { await query(`DROP ROLE IF EXISTS ${ROLE}`); } catch { /* ignore */ }
    }

    expect(await countRows()).toBe(1);
  });

  // Boot-time grant heal (owner path): mirrors the table self-heal so a redeploy that
  // skips db:init still re-applies clinic_api's INSERT grant. Idempotent + safe to run
  // whether or not the clinic_api role exists in the test DB, so it must never throw.
  test("grantOpsLogSink no-ops when clinic_api absent, is idempotent when present", async () => {
    await expect(grantOpsLogSink()).resolves.toBeUndefined();
    await expect(grantOpsLogSink()).resolves.toBeUndefined();
  });

  test("warn and error persist a row; info does not", async () => {
    await insertOpsLog({ ts: TS, level: "info",  service: SVC, message: "info-msg" });
    await insertOpsLog({ ts: TS, level: "warn",  service: SVC, message: "warn-msg" });
    await insertOpsLog({ ts: TS, level: "error", service: SVC, message: "error-msg" });

    expect(await countRows()).toBe(2);
    const res = await query<{ level: string }>(
      "SELECT level FROM ops_log WHERE service = $1 ORDER BY level",
      [SVC],
    );
    expect(res.rows.map((r) => r.level)).toEqual(["error", "warn"]);
  });

  test("meta (with correlationId) round-trips as jsonb", async () => {
    await insertOpsLog({
      ts: TS,
      level: "error",
      service: SVC,
      message: "with-meta",
      meta: { correlationId: "run-7", detail: "boom" },
    });
    const res = await query<{ meta: { correlationId?: string; detail?: string } | null }>(
      "SELECT meta FROM ops_log WHERE service = $1 LIMIT 1",
      [SVC],
    );
    expect(res.rows[0]?.meta).toEqual({ correlationId: "run-7", detail: "boom" });
  });

  test("null meta is stored as NULL", async () => {
    await insertOpsLog({ ts: TS, level: "warn", service: SVC, message: "no-meta" });
    const res = await query<{ meta: unknown }>(
      "SELECT meta FROM ops_log WHERE service = $1 LIMIT 1",
      [SVC],
    );
    expect(res.rows[0]?.meta).toBeNull();
  });

  test("pruneOpsLog deletes rows older than the retention window, keeps recent", async () => {
    // One old row (40 days ago) + one fresh row.
    const oldTs = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    await insertOpsLog({ ts: oldTs, level: "warn",  service: SVC, message: "old" });
    await insertOpsLog({ ts: TS,    level: "error", service: SVC, message: "fresh" });
    expect(await countRows()).toBe(2);

    const removed = await pruneOpsLog(30);
    expect(removed).toBeGreaterThanOrEqual(1);

    const res = await query<{ msg: string }>(
      "SELECT msg FROM ops_log WHERE service = $1",
      [SVC],
    );
    expect(res.rows.map((r) => r.msg)).toEqual(["fresh"]);
  });
});
