import { describe, it, expect } from "vitest";
import { ZaloApiError } from "../../../src/shared/zalo/errors";
import { config } from "../../../src/shared/config";
import {
  computeBackoffMs,
  decideOutcome,
  checkClaimLeaseInvariant,
  assertClaimLeaseInvariant,
  withDeliveryTimeout,
  DeliveryTimeoutError,
  CLAIM_LEASE_MARGIN_MS,
} from "../../../src/services/delivery/worker";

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
  it("a delivery timeout is a non-Zalo throw → treated as retryable/transient", () => {
    // CRIT-2: a per-row timeout must back the row off, NEVER mark it sent.
    expect(decideOutcome(new DeliveryTimeoutError(20_000), 1, MAX, NOW, BASE, CAP).next).toBe("retry");
  });
});

describe("checkClaimLeaseInvariant (CRIT-2)", () => {
  it("holds for the real config values with ≥30% headroom", () => {
    const c = checkClaimLeaseInvariant(
      config.outbox.batchSize,
      config.zalo.sendTimeoutMs,
      config.outbox.claimTtlMinutes,
    );
    expect(c.ok).toBe(true);
    expect(c.requiredMs).toBeLessThan(c.leaseMs);
    expect(c.headroomRatio).toBeGreaterThanOrEqual(0.30);
  });

  it("proves the shipped defaults: 20×20000 + 30000 = 430000ms < 600000ms lease, 33% headroom", () => {
    const c = checkClaimLeaseInvariant(20, 20_000, 10);
    expect(c.worstCaseMs).toBe(400_000);
    expect(c.requiredMs).toBe(400_000 + CLAIM_LEASE_MARGIN_MS);
    expect(c.leaseMs).toBe(600_000);
    expect(c.ok).toBe(true);
    expect(c.headroomRatio).toBeCloseTo(1 / 3, 5);
  });

  it("fails when the batch's worst-case send time can outlast the claim lease", () => {
    // batchSize 40 × 20s = 800s worst case vs a 10-min (600s) lease → reaper could race.
    const c = checkClaimLeaseInvariant(40, 20_000, 10);
    expect(c.ok).toBe(false);
    expect(c.requiredMs).toBeGreaterThan(c.leaseMs);
  });

  it("fails when headroom is under 30% even if the +margin inequality barely holds", () => {
    // 25×20000 = 500000; +30000 = 530000 < 600000 (inequality holds) but headroom is
    // (600000-500000)/600000 = 16.7% < 30% → still rejected.
    const c = checkClaimLeaseInvariant(25, 20_000, 10);
    expect(c.requiredMs).toBeLessThan(c.leaseMs);
    expect(c.headroomRatio).toBeLessThan(0.30);
    expect(c.ok).toBe(false);
  });

  it("assertClaimLeaseInvariant() does not throw for the real config", () => {
    expect(() => assertClaimLeaseInvariant()).not.toThrow();
  });
});

describe("withDeliveryTimeout (CRIT-2)", () => {
  it("resolves the wrapped value when it settles before the timeout", async () => {
    await expect(withDeliveryTimeout(Promise.resolve("msgid-9"), 1_000)).resolves.toBe("msgid-9");
  });

  it("rejects with DeliveryTimeoutError when the wrapped promise outruns the budget", async () => {
    const never = new Promise<string>(() => { /* never settles */ });
    await expect(withDeliveryTimeout(never, 10)).rejects.toBeInstanceOf(DeliveryTimeoutError);
  });
});
