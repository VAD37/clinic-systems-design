/**
 * Unit tests for decideAlerts — the pure dedup/recovery logic behind the
 * near-real-time health alerting. No DB.
 *
 * Run: npx vitest run --project=unit tests/unit/healthcheck/alert-state.test.ts
 */

import { describe, test, expect } from "vitest";
import { decideAlerts, type AlertState } from "../../../src/services/healthcheck/alert-state";
import type { HealthCheck } from "../../../src/services/healthcheck/report";

const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;
const REPEAT = 6 * HOUR;

const down = (name: string): HealthCheck => ({ name, severity: "down", detail: `${name} is down` });
const ok = (name: string): HealthCheck => ({ name, severity: "ok", detail: `${name} ok` });

describe("decideAlerts — new incidents", () => {
  test("a newly-down check alerts and is tracked with now as last-alerted", () => {
    const d = decideAlerts([], [down("zalo-payment"), ok("service:db")], NOW, REPEAT);
    expect(d.toAlert.map((c) => c.name)).toEqual(["zalo-payment"]);
    expect(d.recovered).toEqual([]);
    expect(d.nextStates).toEqual([{ checkName: "zalo-payment", detail: "zalo-payment is down", lastAlertedAtMs: NOW }]);
  });

  test("ok/warn checks never alert", () => {
    const warn: HealthCheck = { name: "zalo-token", severity: "warn", detail: "expires in 5h" };
    const d = decideAlerts([], [ok("service:db"), warn], NOW, REPEAT);
    expect(d.toAlert).toEqual([]);
    expect(d.nextStates).toEqual([]);
  });
});

describe("decideAlerts — dedup while still down", () => {
  const prevRecent: AlertState[] = [{ checkName: "zalo-payment", detail: "old", lastAlertedAtMs: NOW - 1 * HOUR }];

  test("does NOT re-alert a check alerted within the repeat window", () => {
    const d = decideAlerts(prevRecent, [down("zalo-payment")], NOW, REPEAT);
    expect(d.toAlert).toEqual([]);
    // keeps the prior alert time, refreshes detail
    expect(d.nextStates).toEqual([{ checkName: "zalo-payment", detail: "zalo-payment is down", lastAlertedAtMs: NOW - 1 * HOUR }]);
  });

  test("DOES re-alert once the repeat window has elapsed", () => {
    const prevStale: AlertState[] = [{ checkName: "zalo-payment", detail: "old", lastAlertedAtMs: NOW - 7 * HOUR }];
    const d = decideAlerts(prevStale, [down("zalo-payment")], NOW, REPEAT);
    expect(d.toAlert.map((c) => c.name)).toEqual(["zalo-payment"]);
    expect(d.nextStates[0].lastAlertedAtMs).toBe(NOW);
  });

  test("a tracked-but-never-alerted check alerts now", () => {
    const prevNull: AlertState[] = [{ checkName: "crawler", detail: "x", lastAlertedAtMs: null }];
    const d = decideAlerts(prevNull, [down("crawler")], NOW, REPEAT);
    expect(d.toAlert.map((c) => c.name)).toEqual(["crawler"]);
  });
});

describe("decideAlerts — recovery", () => {
  test("a check that was down and is now healthy is reported recovered and untracked", () => {
    const prev: AlertState[] = [{ checkName: "service:nocodb", detail: "down", lastAlertedAtMs: NOW - 1 * HOUR }];
    const d = decideAlerts(prev, [ok("service:nocodb")], NOW, REPEAT);
    expect(d.recovered).toEqual(["service:nocodb"]);
    expect(d.toAlert).toEqual([]);
    expect(d.nextStates).toEqual([]); // no longer tracked
  });

  test("a check that disappears entirely from the report also counts as recovered", () => {
    const prev: AlertState[] = [{ checkName: "daily-reset", detail: "down", lastAlertedAtMs: NOW - 1 * HOUR }];
    const d = decideAlerts(prev, [ok("service:db")], NOW, REPEAT);
    expect(d.recovered).toEqual(["daily-reset"]);
  });
});

describe("decideAlerts — independence between checks", () => {
  test("a persistent (recently-alerted) check does not suppress a fresh alert on another", () => {
    const prev: AlertState[] = [{ checkName: "zalo-payment", detail: "old", lastAlertedAtMs: NOW - 1 * HOUR }];
    const d = decideAlerts(prev, [down("zalo-payment"), down("service:redis")], NOW, REPEAT);
    // payment is deduped; redis is new → only redis alerts
    expect(d.toAlert.map((c) => c.name)).toEqual(["service:redis"]);
    expect(d.nextStates.map((s) => s.checkName).sort()).toEqual(["service:redis", "zalo-payment"]);
  });
});
