import { describe, test, expect } from "vitest";
import { renderAlertEmail } from "../../../src/services/healthcheck/render";
import type { HealthReport } from "../../../src/services/healthcheck/report";

const CHECKED_AT = new Date("2026-06-22T00:00:00Z");

const downReport: HealthReport = {
  healthy: false,
  alerts: [
    "nocodb is DOWN — container not responding",
    "crawler likely wedged — last incremental refresh completed 60 min ago",
  ],
  checks: [
    { name: "service:db", severity: "ok", detail: "db is up" },
    { name: "service:nocodb", severity: "down", detail: "nocodb is DOWN — container not responding" },
    { name: "crawler", severity: "down", detail: "crawler likely wedged — last incremental refresh completed 60 min ago" },
    { name: "zalo-token", severity: "warn", detail: "Zalo token expires in 36h" },
  ],
};

describe("renderAlertEmail", () => {
  test("subject flags an alert and the number of issues", () => {
    const { subject } = renderAlertEmail(downReport, CHECKED_AT);
    expect(subject).toContain("ALERT");
    expect(subject).toContain("2");
  });

  test("text body lists every alert", () => {
    const { text } = renderAlertEmail(downReport, CHECKED_AT);
    for (const a of downReport.alerts) {
      expect(text).toContain(a);
    }
  });

  test("html body includes the full board (ok + warn + down checks)", () => {
    const { html } = renderAlertEmail(downReport, CHECKED_AT);
    expect(html).toContain("service:db");
    expect(html).toContain("zalo-token");
    expect(html).toContain("nocodb");
  });

  test("warn-level checks do not appear in the alerts subject count", () => {
    const { subject } = renderAlertEmail(downReport, CHECKED_AT);
    // 2 down checks → "2", not 3 (the warn must not be counted)
    expect(subject).not.toContain("3 issue");
  });
});

describe("renderAlertEmail — deduped alert set + recovery notices", () => {
  test("an explicit alerts override headlines only that subset", () => {
    const { subject, text } = renderAlertEmail(downReport, CHECKED_AT, {
      alerts: ["nocodb is DOWN — container not responding"],
    });
    expect(subject).toContain("1 issue");
    expect(text).toContain("nocodb is DOWN");
  });

  test("with no active alerts but a recovery, subject flips to RECOVERED and lists it", () => {
    const { subject, text, html } = renderAlertEmail(downReport, CHECKED_AT, {
      alerts: [],
      recovered: ["service:nocodb"],
    });
    expect(subject).toContain("RECOVERED");
    expect(text).toContain("Recovered:");
    expect(text).toContain("service:nocodb");
    expect(html).toContain("Recovered");
  });
});
