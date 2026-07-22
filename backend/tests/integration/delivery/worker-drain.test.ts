import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { query } from "../../../src/db/client";
import { ensureOutboxTable, enqueueOutbox } from "../../../src/shared/db/outbox";
import { ensureZaloMessagesDedupKey } from "../../../src/shared/zalo/send";
import { runOutboxDrainOnce } from "../../../src/services/delivery/worker";
import { ZaloApiError } from "../../../src/shared/zalo/errors";
import type { OutboxEnqueue } from "../../../src/shared/schema";

const row = (dedup: string): OutboxEnqueue => ({
  dedupKey: dedup,
  aggregateType: "workflow_event",
  aggregateId: "DT99W01",
  channel: "zbs",
  templateId: "563442",
  payload: {
    kind: "template",
    recipient: { phone: "0900000000", zaloId: null },
    templateId: "563442",
    params: { id: "DT99W01" },
  },
});

describe("runOutboxDrainOnce", () => {
  beforeAll(async () => { await ensureOutboxTable(); await ensureZaloMessagesDedupKey(); });
  afterEach(async () => { await query("DELETE FROM outbox_messages WHERE aggregate_id = 'DT99W01'"); });

  it("marks a delivered row 'sent'", async () => {
    await enqueueOutbox(row("workflow_event:DT99W01:ok"));
    const r = await runOutboxDrainOnce({ deliver: async () => "msgid-1" });
    expect(r.sent).toBe(1);
    const s = await query("SELECT status, sent_at FROM outbox_messages WHERE dedup_key = 'workflow_event:DT99W01:ok'");
    expect(s.rows[0].status).toBe("sent");
    expect(s.rows[0].sent_at).not.toBeNull();
  });

  it("backs off a retryable failure (status pending, attempts+1, next_attempt_at in the future)", async () => {
    await enqueueOutbox(row("workflow_event:DT99W01:retry"));
    await runOutboxDrainOnce({ deliver: async () => { throw new ZaloApiError(-32, "rate", "zbs"); } });
    const s = await query("SELECT status, attempts, next_attempt_at > now() AS future FROM outbox_messages WHERE dedup_key = 'workflow_event:DT99W01:retry'");
    expect(s.rows[0].status).toBe("pending");
    expect(s.rows[0].attempts).toBe(1);
    expect(s.rows[0].future).toBe(true);
  });

  it("dead-letters a non-retryable failure on first attempt", async () => {
    await enqueueOutbox(row("workflow_event:DT99W01:dead"));
    const r = await runOutboxDrainOnce({ deliver: async () => { throw new ZaloApiError(-137, "charge failed", "zbs"); } });
    expect(r.dead).toBe(1);
    const s = await query("SELECT status, last_error->>'category' AS cat FROM outbox_messages WHERE dedup_key = 'workflow_event:DT99W01:dead'");
    expect(s.rows[0].status).toBe("dead");
    expect(s.rows[0].cat).toBe("payment");
  });
});
