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
import { nextWatermark, nextWatermarkAfterPass } from "../../../src/services/delivery/reconciler";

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

describe("nextWatermarkAfterPass (truncated-batch skip guard, BUG #1)", () => {
  const passStartMs = Date.UTC(2026, 6, 22, 12, 0, 0);
  const safetyLapMs = 30 * 60_000;

  it("NON-truncated pass advances to passStart − safety lap (unchanged behavior)", () => {
    const lastProcessedAt = new Date(passStartMs - 5 * 86_400_000); // an old backdated candidate
    const wm = nextWatermarkAfterPass({ truncated: false, passStartMs, safetyLapMs, lastProcessedAt });
    expect(wm.getTime()).toBe(passStartMs - safetyLapMs);
  });

  it("TRUNCATED pass resumes AT the last processed candidate — never past unprocessed rows", () => {
    // A multi-day backlog: the last of the 200 processed candidates is 5 days old, far
    // below passStart − safetyLap. Advancing to passStart − lap would strand candidates 201+.
    const lastProcessedAt = new Date(passStartMs - 5 * 86_400_000);
    const wm = nextWatermarkAfterPass({ truncated: true, passStartMs, safetyLapMs, lastProcessedAt });
    expect(wm.getTime()).toBe(lastProcessedAt.getTime());
    // Critically, the watermark did NOT jump forward past the remaining backlog.
    expect(wm.getTime()).toBeLessThan(passStartMs - safetyLapMs);
  });

  it("TRUNCATED but no rows processed (defensive) falls back to the safety-lap advance", () => {
    const wm = nextWatermarkAfterPass({ truncated: true, passStartMs, safetyLapMs, lastProcessedAt: null });
    expect(wm.getTime()).toBe(passStartMs - safetyLapMs);
  });

  it("returns a Date instance in the truncated case", () => {
    const wm = nextWatermarkAfterPass({ truncated: true, passStartMs, safetyLapMs, lastProcessedAt: new Date(passStartMs - 1000) });
    expect(wm).toBeInstanceOf(Date);
  });
});
