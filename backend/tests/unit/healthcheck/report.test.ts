import { describe, test, expect } from "vitest";
import {
  buildHealthReport,
  shouldAlert,
  DEFAULT_THRESHOLDS,
  type HealthInput,
} from "../../../src/services/healthcheck/report";

const NOW = 1_700_000_000_000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

// A fully-healthy snapshot. Each test overrides just the slice it exercises.
const healthy: HealthInput = {
  nowMs: NOW,
  services: [
    { name: "db", up: true },
    { name: "redis", up: true },
    { name: "minio", up: true },
    { name: "nocodb", up: true },
    { name: "scheduler", up: true },
  ],
  crawler: { lastRunStartedAtMs: NOW - 4 * MIN }, // refreshed 4 min ago
  zalo: {
    delivered24h: 20,
    failed24h: 0,
    tokenExpiresAtMs: NOW + 5 * 24 * HOUR, // 5 days out
  },
  schedulerUptimeSeconds: 6 * 3600, // 6h — well under the daily-reset ceiling
};

describe("buildHealthReport — healthy baseline", () => {
  test("a fully-healthy snapshot raises no alerts", () => {
    const report = buildHealthReport(healthy);
    expect(report.healthy).toBe(true);
    expect(report.alerts).toEqual([]);
    expect(shouldAlert(report)).toBe(false);
  });

  test("every check is present and ok on a healthy snapshot", () => {
    const report = buildHealthReport(healthy);
    expect(report.checks.every((c) => c.severity === "ok")).toBe(true);
    // one per service + crawler + zalo-token + zalo-delivery + daily-reset
    const names = report.checks.map((c) => c.name);
    expect(names).toContain("service:db");
    expect(names).toContain("crawler");
    expect(names).toContain("zalo-token");
    expect(names).toContain("zalo-delivery");
    expect(names).toContain("daily-reset");
  });
});

describe("service liveness", () => {
  test("a down container is a serious alert", () => {
    const report = buildHealthReport({
      ...healthy,
      services: [
        { name: "db", up: true },
        { name: "nocodb", up: false },
      ],
    });
    expect(report.healthy).toBe(false);
    expect(shouldAlert(report)).toBe(true);
    const noco = report.checks.find((c) => c.name === "service:nocodb");
    expect(noco?.severity).toBe("down");
    expect(report.alerts.join(" ")).toContain("nocodb");
  });

  test("multiple down containers each surface in alerts", () => {
    const report = buildHealthReport({
      ...healthy,
      services: [
        { name: "db", up: false },
        { name: "redis", up: false },
      ],
    });
    expect(report.alerts.length).toBe(2);
  });
});

describe("crawler wedge (Playwright stuck)", () => {
  test("fresh refresh is ok", () => {
    const report = buildHealthReport({ ...healthy, crawler: { lastRunStartedAtMs: NOW - 10 * MIN } });
    expect(report.checks.find((c) => c.name === "crawler")?.severity).toBe("ok");
  });

  test("a refresh older than the stale window is a serious alert", () => {
    const report = buildHealthReport({
      ...healthy,
      crawler: { lastRunStartedAtMs: NOW - 60 * MIN }, // > 45-min window
    });
    expect(report.checks.find((c) => c.name === "crawler")?.severity).toBe("down");
    expect(report.alerts.join(" ").toLowerCase()).toContain("crawler");
  });

  test("no run history is treated as ok, not wedged (boot covered by start_period)", () => {
    const report = buildHealthReport({ ...healthy, crawler: { lastRunStartedAtMs: null } });
    expect(report.checks.find((c) => c.name === "crawler")?.severity).toBe("ok");
  });
});

describe("zalo systemic failure (billing / token)", () => {
  test("most sends failing over 24h is a serious alert", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: { ...healthy.zalo, delivered24h: 2, failed24h: 18 }, // 90% fail
    });
    expect(report.checks.find((c) => c.name === "zalo-delivery")?.severity).toBe("down");
    expect(shouldAlert(report)).toBe(true);
  });

  test("a single failure among many successes does NOT alert (not systemic)", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: { ...healthy.zalo, delivered24h: 30, failed24h: 1 },
    });
    expect(report.checks.find((c) => c.name === "zalo-delivery")?.severity).toBe("ok");
    expect(shouldAlert(report)).toBe(false);
  });

  test("a high fail-rate on tiny volume does NOT alert (too little signal)", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: { ...healthy.zalo, delivered24h: 0, failed24h: 1 }, // below min volume
    });
    expect(report.checks.find((c) => c.name === "zalo-delivery")?.severity).toBe("ok");
  });

  test("token within 24h of expiry is a serious alert (refresh failing)", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: { ...healthy.zalo, tokenExpiresAtMs: NOW + 12 * HOUR },
    });
    expect(report.checks.find((c) => c.name === "zalo-token")?.severity).toBe("down");
  });

  test("token 36h out is a warning, not an alert", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: { ...healthy.zalo, tokenExpiresAtMs: NOW + 36 * HOUR },
    });
    expect(report.checks.find((c) => c.name === "zalo-token")?.severity).toBe("warn");
    expect(shouldAlert(report)).toBe(false);
  });

  test("no token file at all is a serious alert", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: { ...healthy.zalo, tokenExpiresAtMs: null },
    });
    expect(report.checks.find((c) => c.name === "zalo-token")?.severity).toBe("down");
  });
});

describe("daily hard-reset not firing", () => {
  test("scheduler uptime past the ceiling means the midnight reset chain is broken", () => {
    const report = buildHealthReport({ ...healthy, schedulerUptimeSeconds: 30 * 3600 }); // 30h
    expect(report.checks.find((c) => c.name === "daily-reset")?.severity).toBe("down");
    expect(report.alerts.join(" ").toLowerCase()).toContain("reset");
  });

  test("unknown scheduler uptime emits no reset check (the service probe covers a down scheduler)", () => {
    const report = buildHealthReport({ ...healthy, schedulerUptimeSeconds: null });
    expect(report.checks.find((c) => c.name === "daily-reset")).toBeUndefined();
  });
});

describe("shouldAlert / warn semantics", () => {
  test("warnings alone never trigger an alert (alerts-only on serious)", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: { ...healthy.zalo, tokenExpiresAtMs: NOW + 36 * HOUR }, // warn band
    });
    expect(report.checks.some((c) => c.severity === "warn")).toBe(true);
    expect(shouldAlert(report)).toBe(false);
  });

  test("alerts list contains one entry per down check across all dimensions", () => {
    const report = buildHealthReport({
      ...healthy,
      services: [{ name: "db", up: false }],
      crawler: { lastRunStartedAtMs: NOW - 60 * MIN },
      zalo: { delivered24h: 1, failed24h: 19, tokenExpiresAtMs: null },
      schedulerUptimeSeconds: 30 * 3600,
    });
    // db down + crawler + zalo-delivery + zalo-token + daily-reset = 5
    expect(report.alerts.length).toBe(5);
    expect(report.healthy).toBe(false);
  });
});

describe("DEFAULT_THRESHOLDS", () => {
  test("exposes the documented ceilings", () => {
    expect(DEFAULT_THRESHOLDS.crawlerStaleMs).toBe(45 * MIN);
    expect(DEFAULT_THRESHOLDS.tokenDownMs).toBe(24 * HOUR);
    expect(DEFAULT_THRESHOLDS.resetMaxUptimeSeconds).toBe(26 * 3600);
  });
});
