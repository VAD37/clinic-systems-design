import { describe, test, expect } from "vitest";
import { applyDebugRoute, makeDebugDeliver } from "../../../src/services/delivery/debug-deliver";
import type { OutboxPayload } from "../../../src/shared/schema";
import type { SendFn } from "../../../src/services/delivery/deliver";

/**
 * THE SAFETY CONTRACT (debug send-reroute). In a debug build the single delivery seam
 * must NEVER let a real patient be messaged:
 *   - default (DEBUG_ZALO_SEND off) → no network call at all, just a log;
 *   - explicitly enabled → the DESTINATION is replaced by the override, so the send
 *     can only reach the override recipient, never the original patient.
 * A release build is a transparent passthrough. These are pure — no DB, no network.
 */

const templatePayload: OutboxPayload = {
  kind: "template",
  recipient: { phone: "0900000001", zaloId: "realuid123" },
  templateId: "563442",
  params: { customer_name: "Nguyen Van A" },
};

const oaTextPayload: OutboxPayload = {
  kind: "oa_text",
  recipient: { zaloId: "realadminuid" },
  text: "admin notice",
};

/** A recording inner SendFn — captures what (if anything) reached the network layer. */
function recordingInner(): { fn: SendFn; calls: Array<{ payload: OutboxPayload; dedupKey: string }> } {
  const calls: Array<{ payload: OutboxPayload; dedupKey: string }> = [];
  const fn: SendFn = async (payload, dedupKey) => {
    calls.push({ payload, dedupKey });
    return "real-msg-id";
  };
  return { fn, calls };
}

describe("applyDebugRoute (pure recipient replacement)", () => {
  test("template + full override → recipient fully replaced", () => {
    const routed = applyDebugRoute(templatePayload, { zaloId: "ovuid", phone: "0911111111" });
    expect(routed).not.toBeNull();
    expect(routed?.kind).toBe("template");
    if (routed?.kind === "template") {
      expect(routed.recipient).toEqual({ zaloId: "ovuid", phone: "0911111111" });
      expect(routed.templateId).toBe("563442");
      expect(routed.params).toEqual({ customer_name: "Nguyen Van A" });
    }
  });

  test("template + phone-only override → zaloId becomes null (no leak of real uid)", () => {
    const routed = applyDebugRoute(templatePayload, { zaloId: null, phone: "0911111111" });
    expect(routed?.kind === "template" && routed.recipient).toEqual({ zaloId: null, phone: "0911111111" });
  });

  test("oa_text + override with zaloId → recipient replaced", () => {
    const routed = applyDebugRoute(oaTextPayload, { zaloId: "ovuid", phone: null });
    expect(routed?.kind === "oa_text" && routed.recipient).toEqual({ zaloId: "ovuid" });
  });

  test("oa_text + phone-only override → null (no OA target, cannot safely send)", () => {
    const routed = applyDebugRoute(oaTextPayload, { zaloId: null, phone: "0911111111" });
    expect(routed).toBeNull();
  });

  test("does not mutate the original payload", () => {
    applyDebugRoute(templatePayload, { zaloId: "ovuid", phone: "0911111111" });
    expect(templatePayload.recipient).toEqual({ phone: "0900000001", zaloId: "realuid123" });
  });
});

describe("makeDebugDeliver (send seam gate)", () => {
  const override = { zaloId: "ovuid", phone: "0911111111" };

  test("release build → transparent passthrough (inner called with ORIGINAL payload)", async () => {
    const { fn, calls } = recordingInner();
    const deliver = makeDebugDeliver(fn, { isDebugBuild: false, sendEnabled: false, override });
    const id = await deliver(templatePayload, "dk-1");
    expect(id).toBe("real-msg-id");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.payload).toBe(templatePayload); // unchanged reference
  });

  test("debug + send disabled → NO network call (log-only), resolves synthetic id", async () => {
    const { fn, calls } = recordingInner();
    const deliver = makeDebugDeliver(fn, { isDebugBuild: true, sendEnabled: false, override });
    const id = await deliver(templatePayload, "dk-2");
    expect(calls).toHaveLength(0);
    expect(typeof id).toBe("string");
    expect(id).not.toBe("real-msg-id");
  });

  test("debug + send enabled + override → inner called with REROUTED payload", async () => {
    const { fn, calls } = recordingInner();
    const deliver = makeDebugDeliver(fn, { isDebugBuild: true, sendEnabled: true, override });
    await deliver(templatePayload, "dk-3");
    expect(calls).toHaveLength(1);
    const sent = calls[0]?.payload;
    expect(sent?.kind === "template" && sent.recipient).toEqual({ zaloId: "ovuid", phone: "0911111111" });
  });

  test("debug + send enabled + NO override configured → no network call (never reaches real patient)", async () => {
    const { fn, calls } = recordingInner();
    const deliver = makeDebugDeliver(fn, { isDebugBuild: true, sendEnabled: true, override: { zaloId: null, phone: null } });
    const id = await deliver(templatePayload, "dk-4");
    expect(calls).toHaveLength(0);
    expect(id).not.toBe("real-msg-id");
  });

  test("debug + send enabled + oa_text + phone-only override → no network call (no OA target)", async () => {
    const { fn, calls } = recordingInner();
    const deliver = makeDebugDeliver(fn, { isDebugBuild: true, sendEnabled: true, override: { zaloId: null, phone: "0911111111" } });
    const id = await deliver(oaTextPayload, "dk-5");
    expect(calls).toHaveLength(0);
    expect(id).not.toBe("real-msg-id");
  });
});
