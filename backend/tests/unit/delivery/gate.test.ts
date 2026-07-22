/**
 * F3c / RISK-4 — the pure drain-time notifications gate decision.
 *
 * decideGate re-checks the notifications master switch AT DRAIN TIME, selectively by
 * aggregate_type. Only patient `workflow_event` sends are gated; `appointment`
 * (booking-confirm) and `admin_notify` always send. A workflow_event is: sent when ON,
 * TERMINALLY skipped when OFF (the muted backlog must not drain), and DEFERRED when the
 * state is unknown (a transient settings-read failure must never terminally drop a
 * reminder backlog).
 *
 * Run: npx vitest run --project=unit tests/unit/delivery/gate.test.ts
 */

import { describe, it, expect } from "vitest";
import { decideGate, type OutboxGateState } from "../../../src/services/delivery/worker";
import type { OutboxAggregateType } from "../../../src/shared/schema";

const STATES: OutboxGateState[] = ["on", "off", "unknown"];

describe("decideGate — workflow_event is the ONLY gated aggregate_type", () => {
  it("workflow_event × on → send", () => {
    expect(decideGate("workflow_event", "on")).toBe("send");
  });
  it("workflow_event × off → skip (terminal — clinic muted, drop the backlog row)", () => {
    expect(decideGate("workflow_event", "off")).toBe("skip");
  });
  it("workflow_event × unknown → defer (transient read failure — retry next tick)", () => {
    expect(decideGate("workflow_event", "unknown")).toBe("defer");
  });
});

describe("decideGate — appointment + admin_notify are NEVER gated", () => {
  const ungated: OutboxAggregateType[] = ["appointment", "admin_notify"];
  for (const type of ungated) {
    for (const state of STATES) {
      it(`${type} × ${state} → send`, () => {
        expect(decideGate(type, state)).toBe("send");
      });
    }
  }
});
