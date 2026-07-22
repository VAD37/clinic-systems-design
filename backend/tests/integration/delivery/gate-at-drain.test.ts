/**
 * F3c / RISK-4 — the drain-time notifications gate, end to end.
 *
 * The delivery worker re-checks `notifications_enabled` AT DRAIN TIME and, when OFF,
 * TERMINALLY suppresses queued `workflow_event` rows (status → 'skipped', no send) so a
 * muted clinic's reminder backlog does NOT drain — WITHOUT touching `appointment`
 * (booking-confirm) or `admin_notify`, which always send. This closes the race where a
 * row was enqueued while notifications were ON, then the clinic muted before the worker
 * ran (the producer-side gate alone leaves that backlog draining).
 *
 * Uses F3CGATE aggregate ids so it never collides with vietmis data.
 *
 * Run: npx vitest run --project=integration tests/integration/delivery/gate-at-drain.test.ts
 */

import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { query } from "../../../src/db/client";
import {
  ensureOutboxTable,
  enqueueOutbox,
  claimOutboxBatch,
  releaseOutboxClaim,
} from "../../../src/shared/db/outbox";
import { ensureZaloMessagesDedupKey } from "../../../src/shared/zalo/send";
import { runOutboxDrainOnce } from "../../../src/services/delivery/worker";
import type { OutboxEnqueue, OutboxPayload } from "../../../src/shared/schema";

const AGG = "F3CGATE";

const templatePayload: OutboxPayload = {
  kind: "template",
  recipient: { phone: "0900000000", zaloId: null },
  templateId: "563442",
  params: { id: AGG },
};

const oaTextPayload: OutboxPayload = {
  kind: "oa_text",
  recipient: { zaloId: "zalo-uid-1" },
  text: "admin fan-out notice",
};

const workflowRow: OutboxEnqueue = {
  dedupKey: `workflow_event:${AGG}:wf`,
  aggregateType: "workflow_event",
  aggregateId: AGG,
  channel: "zbs",
  templateId: "563442",
  payload: templatePayload,
};

const appointmentRow: OutboxEnqueue = {
  dedupKey: `appointment:${AGG}:confirm`,
  aggregateType: "appointment",
  aggregateId: AGG,
  channel: "zbs",
  templateId: "563442",
  payload: templatePayload,
};

const adminRow: OutboxEnqueue = {
  dedupKey: `admin_notify:${AGG}:uid1`,
  aggregateType: "admin_notify",
  aggregateId: AGG,
  channel: "oa",
  templateId: null,
  payload: oaTextPayload,
};

async function setNotifications(enabled: boolean): Promise<void> {
  await query(
    `INSERT INTO settings (key_name, enabled, description)
     VALUES ('notifications_enabled', $1, 'test')
     ON CONFLICT (key_name) DO UPDATE SET enabled = $1`,
    [enabled],
  );
}

async function statusOf(dedupKey: string): Promise<string> {
  const r = await query<{ status: string }>("SELECT status FROM outbox_messages WHERE dedup_key = $1", [dedupKey]);
  return r.rows[0]?.status ?? "(missing)";
}

describe("drain-time notifications gate (RISK-4)", () => {
  beforeAll(async () => {
    await ensureOutboxTable();
    await ensureZaloMessagesDedupKey();
  });

  afterEach(async () => {
    await query("DELETE FROM outbox_messages WHERE aggregate_id = $1", [AGG]);
    await query("DELETE FROM zalo_messages WHERE dedup_key LIKE $1", [`%:${AGG}:%`]);
    // Restore the shared-DB default so sibling integration files still see notifications on.
    await setNotifications(true);
  });

  it("OFF: workflow_event is skipped (no send); appointment + admin_notify still deliver", async () => {
    await setNotifications(false);
    await enqueueOutbox(workflowRow);
    await enqueueOutbox(appointmentRow);
    await enqueueOutbox(adminRow);

    const calls: string[] = [];
    const deliver = async (_p: OutboxPayload, dedupKey: string): Promise<string> => {
      calls.push(dedupKey);
      return "msgid-delivered";
    };

    const r = await runOutboxDrainOnce({ deliver });

    // workflow_event: gated at drain — terminal 'skipped', deliver NOT invoked for it.
    expect(await statusOf(workflowRow.dedupKey)).toBe("skipped");
    expect(calls).not.toContain(workflowRow.dedupKey);
    expect(r.gated).toBe(1);

    // appointment + admin_notify: never gated — delivered and marked 'sent'.
    expect(calls).toContain(appointmentRow.dedupKey);
    expect(calls).toContain(adminRow.dedupKey);
    expect(await statusOf(appointmentRow.dedupKey)).toBe("sent");
    expect(await statusOf(adminRow.dedupKey)).toBe("sent");
    expect(r.sent).toBe(2);

    // The gate suppression is NOT the sent-ledger skip counter.
    expect(r.skipped).toBe(0);
  });

  it("ON: workflow_event delivers normally", async () => {
    await setNotifications(true);
    await enqueueOutbox(workflowRow);

    const calls: string[] = [];
    const deliver = async (_p: OutboxPayload, dedupKey: string): Promise<string> => {
      calls.push(dedupKey);
      return "msgid-delivered";
    };

    const r = await runOutboxDrainOnce({ deliver });

    expect(calls).toContain(workflowRow.dedupKey);
    expect(await statusOf(workflowRow.dedupKey)).toBe("sent");
    expect(r.sent).toBe(1);
    expect(r.gated).toBe(0);
  });

  it("defer primitive: releaseOutboxClaim re-queues a claimed row to 'pending' without bumping attempts", async () => {
    // The full "unknown" drain path (a settings-read that THROWS → decideGate returns
    // "defer") is not simulable here without a DB-error injection seam on the settings
    // read, so we verify the DB primitive the defer branch calls: it must re-queue the
    // row for the next tick WITHOUT pushing it toward the dead-letter ceiling.
    await enqueueOutbox(workflowRow);
    const claimed = await claimOutboxBatch(10);
    const id = claimed.find((m) => m.dedup_key === workflowRow.dedupKey)?.id;
    expect(id).toBeTruthy();
    expect(await statusOf(workflowRow.dedupKey)).toBe("claimed");

    const released = await releaseOutboxClaim(id!);
    expect(released).toBe(true);

    const s = await query<{ status: string; attempts: number; future: boolean }>(
      "SELECT status, attempts, next_attempt_at <= now() AS future FROM outbox_messages WHERE dedup_key = $1",
      [workflowRow.dedupKey],
    );
    expect(s.rows[0].status).toBe("pending"); // re-queued
    expect(s.rows[0].attempts).toBe(0);        // attempts NOT bumped (a settings blip must not near the ceiling)
    expect(s.rows[0].future).toBe(true);       // due immediately (next tick)
  });
});
