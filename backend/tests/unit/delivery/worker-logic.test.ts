import { describe, it, expect } from "vitest";
import { ZaloApiError } from "../../../src/shared/zalo/errors";
import { computeBackoffMs, decideOutcome } from "../../../src/services/delivery/worker";

const BASE = 60_000, CAP = 3_600_000, MAX = 5, NOW = 1_000_000;

describe("computeBackoffMs", () => {
  it("is bounded exponential: min(base*2^(n-1), cap)", () => {
    expect(computeBackoffMs(1, BASE, CAP)).toBe(60_000);      // 1st retry
    expect(computeBackoffMs(2, BASE, CAP)).toBe(120_000);
    expect(computeBackoffMs(3, BASE, CAP)).toBe(240_000);
    expect(computeBackoffMs(99, BASE, CAP)).toBe(CAP);        // capped
  });
});

describe("decideOutcome", () => {
  it("no error → sent", () => {
    expect(decideOutcome(null, 0, MAX, NOW, BASE, CAP).next).toBe("sent");
  });
  it("retryable ZaloApiError below ceiling → retry with backoff", () => {
    const rate = new ZaloApiError(-32, "rate limited", "zbs");   // category rate_limit, isRetryable=true
    const o = decideOutcome(rate, 1, MAX, NOW, BASE, CAP);
    expect(o.next).toBe("retry");
    expect(o.attempts).toBe(2);
    expect(o.nextAttemptAt!.getTime()).toBe(NOW + 120_000);
  });
  it("retryable but at ceiling → dead", () => {
    const rate = new ZaloApiError(-32, "rate limited", "zbs");
    expect(decideOutcome(rate, MAX, MAX, NOW, BASE, CAP).next).toBe("dead");
  });
  it("non-retryable ZaloApiError (payment -137) → dead on first failure", () => {
    const pay = new ZaloApiError(-137, "charge failed", "zbs"); // category payment, isRetryable=false
    expect(decideOutcome(pay, 0, MAX, NOW, BASE, CAP).next).toBe("dead");
  });
  it("non-Zalo throw (network) is treated as retryable/transient", () => {
    expect(decideOutcome(new Error("ECONNRESET"), 1, MAX, NOW, BASE, CAP).next).toBe("retry");
  });
  it("dead/retry outcomes persist a structured last_error (never flatten to a bare string)", () => {
    const pay = new ZaloApiError(-137, "charge failed", "zbs");
    const o = decideOutcome(pay, 0, MAX, NOW, BASE, CAP);
    expect(o.lastError).toMatchObject({ code: -137, category: "payment", retryable: false });
  });
});
