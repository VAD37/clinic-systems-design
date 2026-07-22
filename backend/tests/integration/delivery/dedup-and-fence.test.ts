import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { query } from "../../../src/db/client";
import {
  ensureOutboxTable,
  enqueueOutbox,
  claimOutboxBatch,
  markOutboxSent,
  markOutboxRetry,
  markOutboxDead,
} from "../../../src/shared/db/outbox";
import { ensureZaloMessagesDedupKey, hasZaloMessageWithDedupKey } from "../../../src/shared/zalo/send";
import { runOutboxDrainOnce } from "../../../src/services/delivery/worker";
import type { OutboxEnqueue } from "../../../src/shared/schema";

const row = (dedup: string): OutboxEnqueue => ({
  dedupKey: dedup,
  aggregateType: "workflow_event",
  aggregateId: "DT99DEDUP",
  channel: "zbs",
  templateId: "563442",
  payload: {
    kind: "template",
    recipient: { phone: "0900000000", zaloId: null },
    templateId: "563442",
    params: { id: "DT99DEDUP" },
  },
});

/** Mirror of logMessage's outbox-driven INSERT (send.ts) — used to seed the sent-ledger. */
async function seedLedger(dedupKey: string): Promise<void> {
  await query(
    `INSERT INTO zalo_messages (zalo_id, direction, message_type, content, raw_data, dedup_key, sent_at)
     VALUES ($1, 'out', 'text', $2, $3, $4, NOW())
     ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING`,
    ["MSG-SEED", "[seed]", JSON.stringify({ seeded: true }), dedupKey],
  );
}

describe("sent-ledger dedup + claim fence (security hardening)", () => {
  beforeAll(async () => {
    await ensureOutboxTable();
    await ensureZaloMessagesDedupKey();
  });
  afterEach(async () => {
    await query("DELETE FROM outbox_messages WHERE aggregate_id = 'DT99DEDUP'");
    await query("DELETE FROM zalo_messages WHERE dedup_key LIKE 'workflow_event:DT99DEDUP:%'");
  });

  it("hasZaloMessageWithDedupKey reflects presence in the sent-ledger", async () => {
    const key = "workflow_event:DT99DEDUP:present";
    expect(await hasZaloMessageWithDedupKey(key)).toBe(false);
    await seedLedger(key);
    expect(await hasZaloMessageWithDedupKey(key)).toBe(true);
  });

  it("the partial unique index blocks a racing double-insert (ON CONFLICT dedup_key)", async () => {
    // RISK-3: even if two workers slip past the skip check, the ON CONFLICT sent-ledger
    // insert lands exactly one row — no double-count.
    const key = "workflow_event:DT99DEDUP:conflict";
    await seedLedger(key);
    await seedLedger(key);
    const c = await query("SELECT count(*)::int AS n FROM zalo_messages WHERE dedup_key = $1", [key]);
    expect(c.rows[0].n).toBe(1);
  });

  it("re-drive of an already-sent dedup_key performs NO second Zalo send and NO second ledger row", async () => {
    // Simulate the crash window: a prior attempt delivered + logged (ledger row exists)
    // but crashed before marking the outbox row 'sent'; the reaper reset it to 'pending'
    // and we re-claim it now.
    const key = "workflow_event:DT99DEDUP:redrive";
    await seedLedger(key);
    await enqueueOutbox(row(key));

    let sendCalls = 0;
    const spyDeliver = async (): Promise<string> => { sendCalls += 1; return "msgid-should-not-happen"; };

    const r = await runOutboxDrainOnce({ deliver: spyDeliver });

    expect(sendCalls).toBe(0);          // NO second Zalo send
    expect(r.skipped).toBe(1);
    expect(r.sent).toBe(0);
    const s = await query("SELECT status FROM outbox_messages WHERE dedup_key = $1", [key]);
    expect(s.rows[0].status).toBe("sent"); // outbox row still resolved to 'sent'
    const c = await query("SELECT count(*)::int AS n FROM zalo_messages WHERE dedup_key = $1", [key]);
    expect(c.rows[0].n).toBe(1);         // NO second ledger row
  });

  it("markOutboxSent is fenced: a row the reaper reset to 'pending' is NOT overwritten to 'sent'", async () => {
    const key = "workflow_event:DT99DEDUP:fence-sent";
    await enqueueOutbox(row(key));
    const claimed = await claimOutboxBatch(10);
    const id = claimed.find((m) => m.dedup_key === key)?.id;
    expect(id).toBeTruthy();
    // Simulate the reaper reclaiming the row while this "slow" worker was still sending.
    await query("UPDATE outbox_messages SET status = 'pending', claimed_at = NULL WHERE dedup_key = $1", [key]);
    const ok = await markOutboxSent(id!);
    expect(ok).toBe(false);              // claim lost — no update
    const s = await query("SELECT status FROM outbox_messages WHERE dedup_key = $1", [key]);
    expect(s.rows[0].status).toBe("pending"); // reaper's reset preserved
  });

  it("markOutboxRetry / markOutboxDead are fenced too (return false, leave the row untouched)", async () => {
    const key = "workflow_event:DT99DEDUP:fence-others";
    await enqueueOutbox(row(key));
    await claimOutboxBatch(10);
    const claimed2 = await query<{ id: string }>("SELECT id FROM outbox_messages WHERE dedup_key = $1", [key]);
    const id = claimed2.rows[0].id;
    await query("UPDATE outbox_messages SET status = 'pending', claimed_at = NULL WHERE dedup_key = $1", [key]);

    const retried = await markOutboxRetry(id, 3, new Date(Date.now() + 60_000), { message: "late" });
    expect(retried).toBe(false);
    const dead = await markOutboxDead(id, 9, { message: "late" });
    expect(dead).toBeNull();

    const s = await query("SELECT status, attempts FROM outbox_messages WHERE dedup_key = $1", [key]);
    expect(s.rows[0].status).toBe("pending");
    expect(s.rows[0].attempts).toBe(0); // never bumped by the tardy worker
  });
});
