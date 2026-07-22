import { describe, test, expect } from "vitest";
import { renderBusinessDigest, formatAge } from "../../../src/services/healthcheck/render";
import type { BusinessSnapshot } from "../../../src/services/healthcheck/metrics";

// 07:00 VN on 2026-07-22 == 00:00 UTC on 2026-07-22. "Yesterday" (VN) is 2026-07-21.
const GENERATED_AT = new Date("2026-07-22T00:00:00Z");

const snapshot: BusinessSnapshot = {
  // newest-first, zero-filled: [0] = this week, [1] = last week
  weeklyNewPatients: [
    { weekStart: "2026-07-20", isoWeek: "2026-W30", newPatients: 12 },
    { weekStart: "2026-07-13", isoWeek: "2026-W29", newPatients: 8 },
    { weekStart: "2026-07-06", isoWeek: "2026-W28", newPatients: 5 },
  ],
  dailyMessages: [
    { day: "2026-07-22", sent: 1, failed: 0, skipped: 0 }, // today (partial) — must NOT be used for "yesterday"
    { day: "2026-07-21", sent: 9, failed: 2, skipped: 3 }, // yesterday
  ],
  jobHealth: [
    { jobName: "cron-incremental-prescription-refresh", lastSuccessAt: "2026-07-21T23:55:00Z", lastSuccessAgeSeconds: 300, lastRunAt: "2026-07-21T23:55:00Z", failures24h: 0, runs24h: 288 },
    { jobName: "cron-zalo-token-refresh", lastSuccessAt: "2026-07-21T20:00:00Z", lastSuccessAgeSeconds: 14_400, lastRunAt: "2026-07-21T20:00:00Z", failures24h: 1, runs24h: 6 },
  ],
  backlog: [
    { ageBucket: "0-1h", pendingCount: 2 },
    { ageBucket: "1-24h", pendingCount: 5 },
    { ageBucket: "7d+", pendingCount: 1 },
  ],
  backlogTotal: 8,
};

describe("renderBusinessDigest", () => {
  test("subject headlines this week's new patients and yesterday's send/fail", () => {
    const { subject } = renderBusinessDigest(snapshot, GENERATED_AT);
    expect(subject).toContain("DIGEST");
    expect(subject).toContain("12 new patients this week");
    expect(subject).toContain("9 sent / 2 failed yesterday");
  });

  test("text body shows this-week vs last-week delta", () => {
    const { text } = renderBusinessDigest(snapshot, GENERATED_AT);
    expect(text).toContain("2026-W30");
    // 12 this week, 8 last week → +4
    expect(text).toContain("last week 8, +4");
  });

  test("picks the correct 'yesterday' VN day, not today's partial row", () => {
    const { text } = renderBusinessDigest(snapshot, GENERATED_AT);
    expect(text).toContain("Messages yesterday (2026-07-21)");
    expect(text).toContain("sent 9 · failed 2 · skipped 3");
    // today's row (sent 1) must not be the one reported
    expect(text).not.toContain("sent 1 ·");
  });

  test("renders backlog total + ordered buckets", () => {
    const { text } = renderBusinessDigest(snapshot, GENERATED_AT);
    expect(text).toContain("Workflow backlog: 8 pending");
    expect(text).toContain("0-1h: 2");
    expect(text).toContain("1-24h: 5");
    expect(text).toContain("1-7d: 0"); // absent bucket → 0
    expect(text).toContain("7d+: 1");
  });

  test("html job table lists every job with a humanised last-success age", () => {
    const { html } = renderBusinessDigest(snapshot, GENERATED_AT);
    expect(html).toContain("cron-incremental-prescription-refresh");
    expect(html).toContain("cron-zalo-token-refresh");
    expect(html).toContain("5m");  // 300s
    expect(html).toContain("4h");  // 14400s
  });

  test("negative delta is shown with a minus sign", () => {
    const shrinking: BusinessSnapshot = {
      ...snapshot,
      weeklyNewPatients: [
        { weekStart: "2026-07-20", isoWeek: "2026-W30", newPatients: 3 },
        { weekStart: "2026-07-13", isoWeek: "2026-W29", newPatients: 10 },
      ],
    };
    const { text } = renderBusinessDigest(shrinking, GENERATED_AT);
    expect(text).toContain("last week 10, -7");
  });

  test("empty snapshot renders without throwing and reports zeros", () => {
    const empty: BusinessSnapshot = {
      weeklyNewPatients: [],
      dailyMessages: [],
      jobHealth: [],
      backlog: [],
      backlogTotal: 0,
    };
    const { subject, text, html } = renderBusinessDigest(empty, GENERATED_AT);
    expect(subject).toContain("0 new patients this week");
    expect(text).toContain("sent 0 · failed 0 · skipped 0");
    expect(text).toContain("Workflow backlog: 0 pending");
    expect(html).toContain("no scheduler runs recorded yet");
  });
});

describe("formatAge", () => {
  test("formats seconds/minutes/hours/days", () => {
    expect(formatAge(12)).toBe("12s");
    expect(formatAge(300)).toBe("5m");
    expect(formatAge(3_600)).toBe("1h");
    expect(formatAge(14_400)).toBe("4h");
    expect(formatAge(90_000)).toBe("1d");
  });

  test("null / negative / non-finite → 'never'", () => {
    expect(formatAge(null)).toBe("never");
    expect(formatAge(-5)).toBe("never");
    expect(formatAge(Number.NaN)).toBe("never");
  });
});
