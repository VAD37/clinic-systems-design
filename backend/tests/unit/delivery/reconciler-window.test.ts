/**
 * Unit test for the reconciler's pure window math (F4, step 1).
 *
 * nextWatermark advances the reconcile watermark to `passStart − one safety lap` so an
 * in-flight boundary upsert (a delivery event created at the very moment the pass started)
 * is re-examined on the next pass instead of being skipped. Pure — no DB, no clock.
 *
 * Run: npx vitest run --project=unit tests/unit/delivery/reconciler-window.test.ts
 */

import { describe, it, expect } from "vitest";
import { nextWatermark } from "../../../src/services/delivery/reconciler";

describe("nextWatermark (reconciler window math)", () => {
  it("advances to passStart minus one safety lap", () => {
    expect(nextWatermark(1_000_000, 30 * 60_000).getTime()).toBe(1_000_000 - 30 * 60_000);
  });

  it("a zero lap leaves the watermark exactly at passStart", () => {
    expect(nextWatermark(1_700_000_000_000, 0).getTime()).toBe(1_700_000_000_000);
  });

  it("subtracts the full lap for a realistic 30-min default", () => {
    const passStart = Date.UTC(2026, 6, 22, 12, 0, 0);
    expect(nextWatermark(passStart, 30 * 60_000).getTime()).toBe(passStart - 1_800_000);
  });

  it("returns a Date instance", () => {
    expect(nextWatermark(5_000_000, 60_000)).toBeInstanceOf(Date);
  });
});
