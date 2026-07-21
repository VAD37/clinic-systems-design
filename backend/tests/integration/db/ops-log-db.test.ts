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
import { query, closePool } from "../../setup/helpers";
import { ensureOpsLogTable, insertOpsLog, pruneOpsLog } from "../../../src/shared/db/ops-log";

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
