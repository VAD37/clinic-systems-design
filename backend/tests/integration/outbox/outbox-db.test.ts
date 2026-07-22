import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { query, withTransaction } from "../../../src/db/client";
import { ensureOutboxTable, enqueueOutbox, claimOutboxBatch, reapStaleOutboxClaims } from "../../../src/shared/db/outbox";
import type { OutboxEnqueue } from "../../../src/shared/schema";

const sample = (dedup: string): OutboxEnqueue => ({
  dedupKey: dedup, aggregateType: "workflow_event", aggregateId: "DT99TEST01",
  channel: "zbs", templateId: "563442",
  payload: { kind: "template", recipient: { phone: "0900000000", zaloId: null }, templateId: "563442", params: { id: "DT99TEST01" } },
});

describe("outbox_messages", () => {
  beforeAll(async () => { await ensureOutboxTable(); });
  afterEach(async () => { await query("DELETE FROM outbox_messages WHERE aggregate_id LIKE 'DT99%'"); });

  it("enqueue rolls back with the surrounding transaction (Invariant 7)", async () => {
    await expect(withTransaction(async (c) => {
      await enqueueOutbox(sample("workflow_event:DT99TEST01:rollback"), c);
      throw new Error("force rollback");
    })).rejects.toThrow("force rollback");
    const res = await query("SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = 'workflow_event:DT99TEST01:rollback'");
    expect(res.rows[0].n).toBe(0);
  });

  it("re-enqueue of the same dedup_key is a no-op (returns null, no duplicate row)", async () => {
    const first = await enqueueOutbox(sample("workflow_event:DT99TEST01:dedup"));
    const second = await enqueueOutbox(sample("workflow_event:DT99TEST01:dedup"));
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    const res = await query("SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = 'workflow_event:DT99TEST01:dedup'");
    expect(res.rows[0].n).toBe(1);
  });

  it("claimOutboxBatch marks rows claimed and does not re-hand a claimed row", async () => {
    await enqueueOutbox(sample("workflow_event:DT99TEST01:claim"));
    const first = await claimOutboxBatch(10);
    expect(first.map((r) => r.dedup_key)).toContain("workflow_event:DT99TEST01:claim");
    const second = await claimOutboxBatch(10);
    expect(second.map((r) => r.dedup_key)).not.toContain("workflow_event:DT99TEST01:claim");
  });

  it("reaper resets a stale claimed row to pending and bumps attempts", async () => {
    await enqueueOutbox(sample("workflow_event:DT99TEST01:reap"));
    await claimOutboxBatch(10);
    await query("UPDATE outbox_messages SET claimed_at = now() - interval '30 minutes' WHERE dedup_key = 'workflow_event:DT99TEST01:reap'");
    const reaped = await reapStaleOutboxClaims(10);
    expect(reaped).toBeGreaterThanOrEqual(1);
    const res = await query("SELECT status, attempts FROM outbox_messages WHERE dedup_key = 'workflow_event:DT99TEST01:reap'");
    expect(res.rows[0].status).toBe("pending");
    expect(res.rows[0].attempts).toBe(1);
  });
});
