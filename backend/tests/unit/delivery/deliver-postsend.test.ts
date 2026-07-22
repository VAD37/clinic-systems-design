/**
 * B1 fix #1 (PRIMARY) — a post-delivery logging failure must NEVER turn a message Zalo
 * has already ACCEPTED into a retry. If the Zalo send succeeds (assertZaloSuccess passes)
 * but the subsequent sent-ledger write throws, defaultDeliver must still RESOLVE, so the
 * outbox worker's decideOutcome sees no error → outcome "sent", and the Zalo send is NOT
 * repeated. This is the regression guard for the duplicate-patient-spam storm (B1): before
 * the fix, logMessage's throw propagated → decideOutcome classified it retryable → the row
 * re-sent every tick up to maxAttempts.
 *
 * Pure unit test: the Zalo HTTP client (callOaApi) is mocked to succeed and the db
 * `query` seam (logMessage's insert) is mocked to throw.
 * Run: npx vitest run --project=unit tests/unit/delivery/deliver-postsend.test.ts
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// Zalo HTTP layer — send.ts / deliver.ts route through callOaApi / callZbsApi.
const callOaApiMock = vi.fn();
const callZbsApiMock = vi.fn();
vi.mock("../../../src/shared/zalo/client", () => ({
  callOaApi: (...a: unknown[]) => callOaApiMock(...a),
  callZbsApi: (...a: unknown[]) => callZbsApiMock(...a),
}));

// DB seam — logMessage's INSERT runs through query().
const queryMock = vi.fn();
vi.mock("../../../src/db/client", () => ({
  query: (...a: unknown[]) => queryMock(...a),
  withTransaction: vi.fn(),
}));

import { defaultDeliver } from "../../../src/services/delivery/deliver";
import { decideOutcome } from "../../../src/services/delivery/worker";
import type { OutboxPayload } from "../../../src/shared/schema";

beforeEach(() => {
  callOaApiMock.mockReset();
  callZbsApiMock.mockReset();
  queryMock.mockReset();
});

const OA_OK = { error: 0, message: "OK", data: { message_id: "ZMSG-1" } };
const DECIDE = (err: unknown | null): ReturnType<typeof decideOutcome> =>
  decideOutcome(err, 0, 5, Date.now(), 60_000, 3_600_000);

describe("defaultDeliver — post-send ledger failure keeps outcome 'sent' (B1 fix #1)", () => {
  it("resolves (does not throw) when Zalo accepted but logMessage's insert throws → worker sees 'sent'", async () => {
    callOaApiMock.mockResolvedValue(OA_OK);
    // logMessage insert fails AFTER the Zalo send already succeeded (non-42P10 so it is
    // rethrown by logMessage and must be swallowed at the send-function boundary).
    queryMock.mockRejectedValue(new Error('relation "zalo_messages" lock timeout'));

    const payload: OutboxPayload = { kind: "oa_text", recipient: { zaloId: "U123" }, text: "Xin chào" };

    // Mirror the worker's send→decide path exactly.
    let err: unknown | null = null;
    try {
      await defaultDeliver(payload, "workflow_event:DT99:prescription_delivery");
    } catch (e) {
      err = e;
    }

    expect(err).toBeNull(); // the post-send logging failure was swallowed
    expect(DECIDE(err).next).toBe("sent");
    // The Zalo send happened exactly once — no in-deliver retry / duplicate send.
    expect(callOaApiMock).toHaveBeenCalledTimes(1);
  });

  it("still surfaces a genuine Zalo send failure (does NOT mask real send errors)", async () => {
    // error !== 0 → assertZaloSuccess throws BEFORE logMessage; must surface for retry/dead.
    callOaApiMock.mockResolvedValue({ error: -32, message: "rate limited" });
    queryMock.mockResolvedValue({ rows: [] });

    const payload: OutboxPayload = { kind: "oa_text", recipient: { zaloId: "U123" }, text: "hi" };
    let err: unknown | null = null;
    try {
      await defaultDeliver(payload, "k");
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeNull();
    expect(DECIDE(err).next).toBe("retry"); // -32 rate_limit is retryable → not silently "sent"
    // logMessage never ran — the send threw first.
    expect(queryMock).not.toHaveBeenCalled();
  });
});
