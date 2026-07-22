/**
 * B1 fix #2 — logMessage degrades gracefully when the sent-ledger arbiter index
 * (zm_dedup_key_uidx) is absent. The `ON CONFLICT (dedup_key)` insert then fails with
 * Postgres SQLSTATE 42P10 ("there is no unique or exclusion constraint matching the
 * ON CONFLICT specification"). logMessage must retry the SAME insert WITHOUT the
 * ON CONFLICT clause so the send is still recorded (the next-tick SELECT-based
 * skip-before-send then prevents a resend). Any OTHER error is rethrown here (fix #1
 * swallows it at the caller — it must NOT be swallowed inside logMessage).
 *
 * Pure unit test — the db/client `query` seam is mocked (no Postgres).
 * Run: npx vitest run --project=unit tests/unit/shared/zalo-logmessage.test.ts
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the DB seam. send.ts imports { query, withTransaction } from ../../db/client.
const queryMock = vi.fn();
vi.mock("../../../src/db/client", () => ({
  query: (...args: unknown[]) => queryMock(...args),
  // send.ts also imports withTransaction (ensureZaloMessagesDedupKey); these tests never
  // exercise it — a stub keeps the module graph loadable.
  withTransaction: vi.fn(),
}));

import { logMessage } from "../../../src/shared/zalo/send";

beforeEach(() => {
  queryMock.mockReset();
});

/** A pg-shaped error carrying a SQLSTATE `code` (as the node-postgres driver surfaces it). */
function pgError(code: string, message: string): Error {
  const e = new Error(message);
  Object.defineProperty(e, "code", { value: code, enumerable: true });
  return e;
}

describe("logMessage — sent-ledger arbiter (42P10) degradation (B1 fix #2)", () => {
  it("falls back to a plain INSERT (no ON CONFLICT) when the ON CONFLICT insert throws 42P10", async () => {
    queryMock
      .mockRejectedValueOnce(
        pgError("42P10", "there is no unique or exclusion constraint matching the ON CONFLICT specification"),
      )
      .mockResolvedValueOnce({ rows: [] });

    await expect(
      logMessage("ZMSG1", "hi", { ok: true }, "workflow_event:DT99:prescription_delivery"),
    ).resolves.toBeUndefined();

    expect(queryMock).toHaveBeenCalledTimes(2);
    const firstSql = String(queryMock.mock.calls[0]?.[0]);
    const secondSql = String(queryMock.mock.calls[1]?.[0]);
    expect(firstSql).toContain("ON CONFLICT");
    expect(secondSql).not.toContain("ON CONFLICT");
    // The row is still recorded on the fallback path — same target + same params.
    expect(secondSql).toContain("INSERT INTO zalo_messages");
    expect(queryMock.mock.calls[1]?.[1]).toEqual([
      "ZMSG1",
      "hi",
      JSON.stringify({ ok: true }),
      "workflow_event:DT99:prescription_delivery",
    ]);
  });

  it("rethrows a non-42P10 error (does NOT fall back, does NOT swallow here)", async () => {
    queryMock.mockRejectedValueOnce(pgError("23505", "duplicate key value violates unique constraint"));
    await expect(logMessage("ZMSG2", "hi", {}, "k")).rejects.toThrow();
    expect(queryMock).toHaveBeenCalledTimes(1); // no plain-insert retry attempted
  });

  it("normal path (index present) uses ON CONFLICT exactly once — no double insert", async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    await logMessage("ZMSG3", "hi", {}, "k");
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(String(queryMock.mock.calls[0]?.[0])).toContain("ON CONFLICT");
  });
});
