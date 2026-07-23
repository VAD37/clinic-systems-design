/**
 * Fail-loud regression (BUG #5): a failure-signal collector that THROWS must drive
 * its dimension to `down` (fail loud), never to the healthy default (fail silent).
 *
 * probes.ts represents a thrown failure-signal collector with a distinct `null`
 * sentinel (kept distinct from `undefined`, which older fixtures use to mean "not
 * provided / healthy"). These tests pin that null → down routing in the pure
 * classifier so a partial DB degradation (the 530cd9b corrupt-index incident class)
 * that spares `SELECT 1` but throws the heavier reads can no longer read as healthy.
 */

import { describe, test, expect } from "vitest";
import { buildHealthReport, type HealthInput } from "../../../src/services/healthcheck/report";

const NOW = 1_700_000_000_000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

// A fully-healthy snapshot; each test nulls exactly one failure-signal slice.
const base: HealthInput = {
  nowMs: NOW,
  services: [
    { name: "db", up: true },
    { name: "redis", up: true },
    { name: "minio", up: true },
    { name: "nocodb", up: true },
    { name: "scheduler", up: true },
  ],
  crawler: { lastSuccessStartedAtMs: NOW - 4 * MIN, consecutiveFailures: 0 },
  prescriptions: { lastInsertAtMs: NOW - 2 * HOUR },
  notify: { lastSuccessfulSendAtMs: NOW - 3 * HOUR },
  vietmisLogin: { consecutiveLoginFailures: 0, lastDetail: null },
  zalo: {
    delivered24h: 20,
    failed24h: 0,
    tokenExpiresAtMs: NOW + 22 * HOUR,
    refresh: { lastSuccessAtMs: NOW - 1 * HOUR, latestRunFailed: false, latestError: null },
    payment: { count: 0, lastDetail: null },
  },
  outbox: { deadLetter24h: 0 },
  schedulerUptimeSeconds: 6 * 3600,
  diskUsedPercent: 40,
};

function checkByName(input: HealthInput, name: string): { severity: string; detail: string } {
  const report = buildHealthReport(input);
  const c = report.checks.find((x) => x.name === name);
  if (!c) throw new Error(`no check named ${name}`);
  return c;
}

describe("BUG #5 — collector error is fail-loud, not fail-silent", () => {
  test("baseline is healthy (guards against a broken base fixture)", () => {
    expect(buildHealthReport(base).healthy).toBe(true);
  });

  test("crawler-crash-loop: null (collector threw) => down + report unhealthy", () => {
    const input: HealthInput = { ...base, crawler: { ...base.crawler, consecutiveFailures: null } };
    expect(checkByName(input, "crawler-crash-loop").severity).toBe("down");
    expect(buildHealthReport(input).healthy).toBe(false);
  });

  test("vietmis-login: null (collector threw) => down + report unhealthy", () => {
    const input: HealthInput = { ...base, vietmisLogin: null };
    expect(checkByName(input, "vietmis-login").severity).toBe("down");
    expect(buildHealthReport(input).healthy).toBe(false);
  });

  test("outbox-deadletter: null (collector threw) => down + report unhealthy", () => {
    const input: HealthInput = { ...base, outbox: { deadLetter24h: null } };
    expect(checkByName(input, "outbox-deadletter").severity).toBe("down");
    expect(buildHealthReport(input).healthy).toBe(false);
  });

  test("zalo-token: refresh null (collector threw) => down + report unhealthy", () => {
    const input: HealthInput = { ...base, zalo: { ...base.zalo, refresh: null } };
    expect(checkByName(input, "zalo-token").severity).toBe("down");
    expect(buildHealthReport(input).healthy).toBe(false);
  });

  test("zalo-delivery: counts null (collector threw) => down + report unhealthy", () => {
    const input: HealthInput = { ...base, zalo: { ...base.zalo, delivered24h: null, failed24h: null } };
    expect(checkByName(input, "zalo-delivery").severity).toBe("down");
    expect(buildHealthReport(input).healthy).toBe(false);
  });

  test("undefined (legacy fixtures) still means healthy, only null means error", () => {
    // Older callers/fixtures omit these optional slices entirely — that must stay ok.
    const legacy: HealthInput = {
      ...base,
      crawler: { lastSuccessStartedAtMs: NOW - 4 * MIN }, // consecutiveFailures absent
      vietmisLogin: undefined,
      outbox: undefined,
    };
    const report = buildHealthReport(legacy);
    expect(report.healthy).toBe(true);
    expect(checkByName(legacy, "crawler-crash-loop").severity).toBe("ok");
    expect(checkByName(legacy, "vietmis-login").severity).toBe("ok");
    expect(checkByName(legacy, "outbox-deadletter").severity).toBe("ok");
  });
});
