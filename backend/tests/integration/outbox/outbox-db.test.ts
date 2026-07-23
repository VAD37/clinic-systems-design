import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { v7 as uuidv7 } from "uuid";
import { query, withTransaction } from "../../../src/db/client";
import { ensureOutboxTable, enqueueOutbox, claimOutboxBatch, reapStaleOutboxClaims } from "../../../src/shared/db/outbox";
import type { OutboxEnqueue } from "../../../src/shared/schema";

const sample = (dedup: string): OutboxEnqueue => ({
  dedupKey: dedup, aggregateType: "workflow_event", aggregateId: "DT99TEST01",
  channel: "zbs", templateId: "563442",
  payload: { kind: "template", recipient: { phone: "0900000000", zaloId: null }, templateId: "563442", params: { id: "DT99TEST01" } },
});

/** Insert a raw row directly (bypassing enqueueOutbox validation) so we can plant a
 *  "poison" row the table's constraints allow but rowToOutbox rejects — there is NO CHECK
 *  on aggregate_type/channel, and the payload JSONB is unconstrained. */
async function insertRawRow(opts: {
  dedupKey: string;
  aggregateType: string;
  channel: string;
  payload: unknown;
}): Promise<string> {
  const id = uuidv7();
  await query(
    `INSERT INTO outbox_messages
       (id, dedup_key, aggregate_type, aggregate_id, channel, template_id, payload, status, next_attempt_at)
     VALUES ($1, $2, $3, 'DT99TEST01', $4, '563442', $5::jsonb, 'pending', now())`,
    [id, opts.dedupKey, opts.aggregateType, opts.channel, JSON.stringify(opts.payload)],
  );
  return id;
}

async function statusOf(id: string): Promise<string> {
  const r = await query<{ status: string }>("SELECT status FROM outbox_messages WHERE id = $1", [id]);
  return r.rows[0]?.status ?? "(missing)";
}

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

  it("BUG #2 — a poison row (bad aggregate_type) is dead-lettered; valid rows still claimed; no throw", async () => {
    // A valid row + a poison row (out-of-union aggregate_type — allowed by the table, but
    // rowToOutbox throws on it). Before the fix, claimOutboxBatch's res.rows.map(rowToOutbox)
    // would throw, aborting the drain and stranding the already-committed 'claimed' batch →
    // reaper resets → re-claim → re-poison every tick (whole pipeline stalled).
    const goodId = await enqueueOutbox(sample("workflow_event:DT99TEST01:good-poison"));
    expect(goodId).not.toBeNull();
    const poisonId = await insertRawRow({
      dedupKey: "workflow_event:DT99TEST01:poison-aggtype",
      aggregateType: "not_a_real_aggregate_type",
      channel: "zbs",
      payload: { kind: "template", recipient: { phone: "0900000000", zaloId: null }, templateId: "563442", params: { id: "DT99TEST01" } },
    });

    // MUST NOT throw despite the poison row in the claimed batch.
    const claimed = await claimOutboxBatch(10);

    // Valid row is returned and delivered as normal.
    expect(claimed.map((r) => r.dedup_key)).toContain("workflow_event:DT99TEST01:good-poison");
    // Poison row is quarantined (dead-lettered) and NOT handed to the worker.
    expect(claimed.map((r) => r.id)).not.toContain(poisonId);
    expect(await statusOf(poisonId)).toBe("dead");
    // The valid row is 'claimed' (not stranded).
    expect(await statusOf(goodId!)).toBe("claimed");
  });

  it("BUG #2 — a poison row (unparseable payload) is dead-lettered; valid rows still claimed", async () => {
    const goodId = await enqueueOutbox(sample("workflow_event:DT99TEST01:good-payload"));
    const poisonId = await insertRawRow({
      dedupKey: "workflow_event:DT99TEST01:poison-payload",
      aggregateType: "workflow_event",
      channel: "zbs",
      payload: { kind: "garbage-not-a-known-kind" }, // parseOutboxPayload → null → rowToOutbox throws
    });

    const claimed = await claimOutboxBatch(10);

    expect(claimed.map((r) => r.dedup_key)).toContain("workflow_event:DT99TEST01:good-payload");
    expect(claimed.map((r) => r.id)).not.toContain(poisonId);
    expect(await statusOf(poisonId)).toBe("dead");
    expect(await statusOf(goodId!)).toBe("claimed");

    // The dead row is out of rotation: a subsequent claim never re-hands it, so the drain
    // cannot re-poison and stall (self-heal proven).
    const second = await claimOutboxBatch(10);
    expect(second.map((r) => r.id)).not.toContain(poisonId);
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
