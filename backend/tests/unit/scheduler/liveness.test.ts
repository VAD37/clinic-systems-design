import { describe, test, expect } from "vitest";
import {
  evaluateSchedulerLiveness,
  isRefreshWedged,
} from "../../../src/services/scheduler/liveness";

const HOURS = 60 * 60 * 1000;

// Baseline: healthy process, well clear of the restart window.
const base = {
  refreshStale: false,
  uptimeMs: 6 * HOURS,
  vnHour: 14,
  dailyRestartHour: 0,
  minUptimeMsForDailyRestart: 12 * HOURS,
};

describe("evaluateSchedulerLiveness", () => {
  test("healthy when refresh is fresh and outside the restart window", () => {
    expect(evaluateSchedulerLiveness(base).healthy).toBe(true);
  });

  test("unhealthy when the incremental refresh has gone stale (wedge)", () => {
    const result = evaluateSchedulerLiveness({ ...base, refreshStale: true });
    expect(result.healthy).toBe(false);
    expect(result.reason).toContain("stale");
  });

  test("unhealthy during the daily restart hour once uptime exceeds the floor", () => {
    const result = evaluateSchedulerLiveness({
      ...base,
      vnHour: 0,
      uptimeMs: 23 * HOURS,
    });
    expect(result.healthy).toBe(false);
    expect(result.reason).toContain("daily");
  });

  test("stays healthy in the restart hour if uptime is below the floor (just restarted — no double restart)", () => {
    const result = evaluateSchedulerLiveness({
      ...base,
      vnHour: 0,
      uptimeMs: 30 * 60 * 1000, // 30 min — restarted near midnight
    });
    expect(result.healthy).toBe(true);
  });

  test("stale wedge takes priority over the restart-window reason", () => {
    const result = evaluateSchedulerLiveness({
      ...base,
      refreshStale: true,
      vnHour: 0,
      uptimeMs: 23 * HOURS,
    });
    expect(result.healthy).toBe(false);
    expect(result.reason).toContain("stale");
  });

  test("stays healthy outside the restart hour no matter how long it has been up", () => {
    const result = evaluateSchedulerLiveness({ ...base, vnHour: 13, uptimeMs: 100 * HOURS });
    expect(result.healthy).toBe(true);
  });

  test("uptime exactly at the floor does not trigger the daily restart (strictly greater)", () => {
    const result = evaluateSchedulerLiveness({
      ...base,
      vnHour: 0,
      uptimeMs: base.minUptimeMsForDailyRestart,
    });
    expect(result.healthy).toBe(true);
  });
});

describe("isRefreshWedged", () => {
  const NOW = 1_700_000_000_000;
  const WINDOW = 45 * 60 * 1000;

  test("not wedged when the last run completed recently (even a FAILED run records a row)", () => {
    expect(isRefreshWedged(NOW - 5 * 60 * 1000, NOW, WINDOW)).toBe(false);
  });

  test("wedged when no run has completed within the window (a hang records nothing)", () => {
    expect(isRefreshWedged(NOW - 60 * 60 * 1000, NOW, WINDOW)).toBe(true);
  });

  test("no run history yet is treated as not wedged (boot is covered by start_period)", () => {
    expect(isRefreshWedged(null, NOW, WINDOW)).toBe(false);
  });
});
