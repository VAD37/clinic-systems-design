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
  crawler: { lastSuccessStartedAtMs: NOW - 4 * MIN }, // last SUCCESSFUL refresh 4 min ago
  prescriptions: { lastInsertAtMs: NOW - 2 * HOUR }, // a new prescription row landed 2h ago
  zalo: {
    delivered24h: 20,
    failed24h: 0,
    tokenExpiresAtMs: NOW + 22 * HOUR, // mid-life: a 25h token refreshed ~3h ago
    refresh: {
      lastSuccessAtMs: NOW - 1 * HOUR, // last 4h-cron rotation succeeded an hour ago
      latestRunFailed: false,
      latestError: null,
    },
  },
  notify: { lastSuccessfulSendAtMs: NOW - 3 * HOUR }, // a patient notification went out 3h ago
  schedulerUptimeSeconds: 6 * 3600, // 6h — well under the daily-reset ceiling
  diskUsedPercent: 40, // plenty of headroom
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
    expect(names).toContain("notify-activity");
    expect(names).toContain("daily-reset");
    expect(names).toContain("prescription-inflow");
    expect(names).toContain("crawler-crash-loop");
    expect(names).toContain("vietmis-login");
    expect(names).toContain("disk-usage");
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

describe("crawler wedge / fast-fail (Playwright broken)", () => {
  test("fresh successful refresh is ok", () => {
    const report = buildHealthReport({ ...healthy, crawler: { lastSuccessStartedAtMs: NOW - 10 * MIN } });
    expect(report.checks.find((c) => c.name === "crawler")?.severity).toBe("ok");
  });

  test("last SUCCESSFUL refresh older than the stale window is a serious alert", () => {
    // Regression: a crawler that RUNS every 5 min but fails instantly (e.g. headed
    // browser, no X server) kept a fresh last-run row, so the old any-status probe
    // read it as healthy for 29 days. Keyed off last *success*, it now alerts.
    const report = buildHealthReport({
      ...healthy,
      crawler: { lastSuccessStartedAtMs: NOW - 60 * MIN }, // > 45-min window
    });
    expect(report.checks.find((c) => c.name === "crawler")?.severity).toBe("down");
    expect(report.alerts.join(" ").toLowerCase()).toContain("crawler");
  });

  test("no successful run history is treated as ok, not wedged (boot covered by start_period)", () => {
    const report = buildHealthReport({ ...healthy, crawler: { lastSuccessStartedAtMs: null } });
    expect(report.checks.find((c) => c.name === "crawler")?.severity).toBe("ok");
  });
});

describe("zalo delivery (billing / systemic send failures)", () => {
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
});

describe("notification silence (no successful patient sends in the weekday window)", () => {
  const DAY = 24 * HOUR;

  test("a recent successful send is ok", () => {
    const report = buildHealthReport({ ...healthy, notify: { lastSuccessfulSendAtMs: NOW - 6 * HOUR } });
    expect(report.checks.find((c) => c.name === "notify-activity")?.severity).toBe("ok");
    expect(shouldAlert(report)).toBe(false);
  });

  test("a send gap WHILE new prescriptions keep arriving is a real break → down + emails", () => {
    // healthy.prescriptions.lastInsertAtMs is recent (NOW - 2h): prescriptions ARE
    // flowing but nothing is going out → the send pipeline is genuinely starved.
    const report = buildHealthReport({ ...healthy, notify: { lastSuccessfulSendAtMs: NOW - 8 * DAY } });
    const chk = report.checks.find((c) => c.name === "notify-activity");
    expect(chk?.severity).toBe("down");
    expect(shouldAlert(report)).toBe(true);
    expect(report.alerts.join(" ").toLowerCase()).toContain("notification");
  });

  test("a send gap with NO new prescriptions in the send window is quiet-not-broken → warn, contributes no page", () => {
    // notify window 1d; last prescription 2d ago — older than the send window (so nothing
    // was there to send → notify warns, not down) yet still inside the 3d prescription-inflow
    // window (crawler is fine). Isolates the notify gate from prescription-inflow, which has
    // its own window and legitimately fires on a truly long empty stretch.
    const t = { ...DEFAULT_THRESHOLDS, notifySilenceDownMs: 1 * DAY };
    const report = buildHealthReport({
      ...healthy,
      notify:        { lastSuccessfulSendAtMs: NOW - 5 * DAY }, // no send in days...
      prescriptions: { lastInsertAtMs: NOW - 2 * DAY },         // ...and none arrived in the send window either
    }, t);
    const chk = report.checks.find((c) => c.name === "notify-activity");
    expect(chk?.severity).toBe("warn");      // expected silence (clinic closed/quiet), not an outage
    expect(shouldAlert(report)).toBe(false); // notify-activity emits no email in the no-inflow case
  });

  test("no send history yet warns but does not page (fresh deploy / empty DB)", () => {
    const report = buildHealthReport({ ...healthy, notify: { lastSuccessfulSendAtMs: null } });
    expect(report.checks.find((c) => c.name === "notify-activity")?.severity).toBe("warn");
    expect(shouldAlert(report)).toBe(false);
  });

  test("the silence window is configurable via thresholds", () => {
    const t = { ...DEFAULT_THRESHOLDS, notifySilenceDownMs: 2 * DAY };
    const report = buildHealthReport({ ...healthy, notify: { lastSuccessfulSendAtMs: NOW - 3 * DAY } }, t);
    expect(report.checks.find((c) => c.name === "notify-activity")?.severity).toBe("down");
  });

  test("a future send timestamp (clock skew) stays ok without a negative age in the message", () => {
    const report = buildHealthReport({ ...healthy, notify: { lastSuccessfulSendAtMs: NOW + 2 * HOUR } });
    const chk = report.checks.find((c) => c.name === "notify-activity");
    expect(chk?.severity).toBe("ok");
    expect(chk?.detail).not.toContain("-"); // no "-2h ago"
  });
});

describe("zalo payment (billing / -137 charge failures)", () => {
  test("no payment field is treated as no billing failures (ok)", () => {
    const report = buildHealthReport(healthy);
    expect(report.checks.find((c) => c.name === "zalo-payment")?.severity).toBe("ok");
  });

  test("any payment-coded failure in 24h is a serious alert naming the cause", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: { ...healthy.zalo, payment: { count: 3, lastDetail: "-137 ZBS Account charge failure" } },
    });
    const pay = report.checks.find((c) => c.name === "zalo-payment");
    expect(pay?.severity).toBe("down");
    expect(shouldAlert(report)).toBe(true);
    expect(pay?.detail.toLowerCase()).toContain("billing");
    expect(pay?.detail).toContain("-137");
  });

  test("zero payment failures does not alert", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: { ...healthy.zalo, payment: { count: 0, lastDetail: null } },
    });
    expect(report.checks.find((c) => c.name === "zalo-payment")?.severity).toBe("ok");
    expect(shouldAlert(report)).toBe(false);
  });
});

describe("prescription inflow (silent-empty crawl — crawler runs green but returns empty)", () => {
  const DAY = 24 * HOUR;

  test("a recent new-prescription insert is ok", () => {
    const report = buildHealthReport({ ...healthy, prescriptions: { lastInsertAtMs: NOW - 6 * HOUR } });
    expect(report.checks.find((c) => c.name === "prescription-inflow")?.severity).toBe("ok");
    expect(shouldAlert(report)).toBe(false);
  });

  test("no new prescription within the silence window is a serious alert (crawler may be silently empty)", () => {
    const report = buildHealthReport({ ...healthy, prescriptions: { lastInsertAtMs: NOW - 5 * DAY } });
    const chk = report.checks.find((c) => c.name === "prescription-inflow");
    expect(chk?.severity).toBe("down");
    expect(shouldAlert(report)).toBe(true);
    expect(chk?.detail.toLowerCase()).toContain("prescription");
  });

  test("no prescriptions on record yet warns but does not page (fresh deploy / empty DB)", () => {
    const report = buildHealthReport({ ...healthy, prescriptions: { lastInsertAtMs: null } });
    expect(report.checks.find((c) => c.name === "prescription-inflow")?.severity).toBe("warn");
    expect(shouldAlert(report)).toBe(false);
  });

  test("a gap just inside the window stays ok (no false page across a normal weekend)", () => {
    // Default window is 72h. The clinic's real longest legit gap (Sat noon → Mon reopen
    // ~52h; a quiet Saturday stretches it to ~70h) must NOT page.
    const report = buildHealthReport({ ...healthy, prescriptions: { lastInsertAtMs: NOW - 71 * HOUR } });
    expect(report.checks.find((c) => c.name === "prescription-inflow")?.severity).toBe("ok");
  });

  test("the silence window is configurable via thresholds", () => {
    const t = { ...DEFAULT_THRESHOLDS, prescriptionSilenceDownMs: 12 * HOUR };
    const report = buildHealthReport({ ...healthy, prescriptions: { lastInsertAtMs: NOW - 18 * HOUR } }, t);
    expect(report.checks.find((c) => c.name === "prescription-inflow")?.severity).toBe("down");
  });

  test("a future insert timestamp (clock skew) stays ok without a negative age in the message", () => {
    const report = buildHealthReport({ ...healthy, prescriptions: { lastInsertAtMs: NOW + 2 * HOUR } });
    const chk = report.checks.find((c) => c.name === "prescription-inflow");
    expect(chk?.severity).toBe("ok");
    expect(chk?.detail).not.toContain("-"); // no "-2h ago"
  });
});

describe("crawler crash-loop (repeated Playwright/Chromium crashes — distinct from staleness)", () => {
  test("no consecutive failures is ok (absent field defaults to none)", () => {
    const report = buildHealthReport(healthy);
    expect(report.checks.find((c) => c.name === "crawler-crash-loop")?.severity).toBe("ok");
  });

  test("isolated failures below the threshold do not page", () => {
    const report = buildHealthReport({
      ...healthy,
      crawler: { lastSuccessStartedAtMs: NOW - 4 * MIN, consecutiveFailures: 3 },
    });
    expect(report.checks.find((c) => c.name === "crawler-crash-loop")?.severity).toBe("ok");
    expect(shouldAlert(report)).toBe(false);
  });

  test("N consecutive failures at the threshold is a serious alert (failing every run)", () => {
    const report = buildHealthReport({
      ...healthy,
      crawler: { lastSuccessStartedAtMs: NOW - 40 * MIN, consecutiveFailures: 6 },
    });
    const chk = report.checks.find((c) => c.name === "crawler-crash-loop");
    expect(chk?.severity).toBe("down");
    expect(shouldAlert(report)).toBe(true);
    expect(chk?.detail).toContain("6");
  });

  test("the crash-loop threshold is configurable via thresholds", () => {
    const t = { ...DEFAULT_THRESHOLDS, crawlerCrashLoopDown: 3 };
    const report = buildHealthReport(
      { ...healthy, crawler: { lastSuccessStartedAtMs: NOW - 20 * MIN, consecutiveFailures: 3 } },
      t,
    );
    expect(report.checks.find((c) => c.name === "crawler-crash-loop")?.severity).toBe("down");
  });
});

describe("vietmis login failure (own check_name so the alert says 'login broken', not 'crawl broken')", () => {
  test("no login failures is ok (absent field defaults to none)", () => {
    const report = buildHealthReport(healthy);
    expect(report.checks.find((c) => c.name === "vietmis-login")?.severity).toBe("ok");
  });

  test("a single login failure does not page (could be a one-off / transient)", () => {
    const report = buildHealthReport({
      ...healthy,
      vietmisLogin: { consecutiveLoginFailures: 1, lastDetail: "login rejected — credentials or form fields invalid" },
    });
    expect(report.checks.find((c) => c.name === "vietmis-login")?.severity).toBe("ok");
    expect(shouldAlert(report)).toBe(false);
  });

  test("2 consecutive login failures is a serious alert naming login (not crawl)", () => {
    const report = buildHealthReport({
      ...healthy,
      vietmisLogin: { consecutiveLoginFailures: 2, lastDetail: "login rejected — credentials or form fields invalid" },
    });
    const chk = report.checks.find((c) => c.name === "vietmis-login");
    expect(chk?.severity).toBe("down");
    expect(shouldAlert(report)).toBe(true);
    expect(chk?.detail.toLowerCase()).toContain("login");
  });

  test("the login-failure threshold is configurable via thresholds", () => {
    const t = { ...DEFAULT_THRESHOLDS, vietmisLoginFailuresDown: 3 };
    const report = buildHealthReport(
      { ...healthy, vietmisLogin: { consecutiveLoginFailures: 2, lastDetail: "login form not found" } },
      t,
    );
    expect(report.checks.find((c) => c.name === "vietmis-login")?.severity).toBe("ok");
  });
});

describe("disk usage (single-VM's likeliest total-outage cause — watched by nothing else)", () => {
  test("well below the warn line is ok", () => {
    const report = buildHealthReport({ ...healthy, diskUsedPercent: 40 });
    expect(report.checks.find((c) => c.name === "disk-usage")?.severity).toBe("ok");
    expect(shouldAlert(report)).toBe(false);
  });

  test("just under the warn line (74%) is still ok", () => {
    const report = buildHealthReport({ ...healthy, diskUsedPercent: 74 });
    expect(report.checks.find((c) => c.name === "disk-usage")?.severity).toBe("ok");
  });

  test("in the warn band (75–84%) warns without paging", () => {
    const report = buildHealthReport({ ...healthy, diskUsedPercent: 80 });
    expect(report.checks.find((c) => c.name === "disk-usage")?.severity).toBe("warn");
    expect(shouldAlert(report)).toBe(false);
  });

  test("exactly at the warn threshold (75%) is warn", () => {
    const report = buildHealthReport({ ...healthy, diskUsedPercent: 75 });
    expect(report.checks.find((c) => c.name === "disk-usage")?.severity).toBe("warn");
  });

  test("at or above the down threshold (85%) is a serious alert", () => {
    const report = buildHealthReport({ ...healthy, diskUsedPercent: 92 });
    const chk = report.checks.find((c) => c.name === "disk-usage");
    expect(chk?.severity).toBe("down");
    expect(shouldAlert(report)).toBe(true);
    expect(chk?.detail.toLowerCase()).toContain("disk");
  });

  test("exactly at the down threshold (85%) is down (boundary)", () => {
    const report = buildHealthReport({ ...healthy, diskUsedPercent: 85 });
    expect(report.checks.find((c) => c.name === "disk-usage")?.severity).toBe("down");
  });

  test("just below the down threshold (84%) is warn, not down (boundary)", () => {
    const report = buildHealthReport({ ...healthy, diskUsedPercent: 84 });
    expect(report.checks.find((c) => c.name === "disk-usage")?.severity).toBe("warn");
  });

  test("an unknown disk figure warns but does NOT page (missing signal must not false-page)", () => {
    const report = buildHealthReport({ ...healthy, diskUsedPercent: null });
    const chk = report.checks.find((c) => c.name === "disk-usage");
    expect(chk?.severity).toBe("warn");
    expect(chk?.detail.toLowerCase()).toContain("unknown");
    expect(shouldAlert(report)).toBe(false);
  });

  test("an absent disk figure (older caller/fixture) is treated as unknown → warn, not down", () => {
    const input: HealthInput = { ...healthy };
    delete input.diskUsedPercent;
    const report = buildHealthReport(input);
    expect(report.checks.find((c) => c.name === "disk-usage")?.severity).toBe("warn");
    expect(shouldAlert(report)).toBe(false);
  });

  test("the disk thresholds are configurable via thresholds", () => {
    const t = { ...DEFAULT_THRESHOLDS, diskUsageDown: 60, diskUsageWarn: 50 };
    const report = buildHealthReport({ ...healthy, diskUsedPercent: 65 }, t);
    expect(report.checks.find((c) => c.name === "disk-usage")?.severity).toBe("down");
  });
});

describe("zalo token refresh", () => {
  // The access token lives ~25h and is refreshed every 4h, so a HEALTHY token is
  // always ~21–25h from expiry. The down signal must therefore come from the
  // refresh job's own success/failure — never from expiry alone.

  test("an observed refresh failure is a serious alert (and emails), even with a far-out token", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: {
        ...healthy.zalo,
        tokenExpiresAtMs: NOW + 60 * HOUR, // expiry looks fine — old threshold logic would say ok
        refresh: { lastSuccessAtMs: NOW - 5 * HOUR, latestRunFailed: true, latestError: "-14014 invalid refresh_token" },
      },
    });
    const tok = report.checks.find((c) => c.name === "zalo-token");
    expect(tok?.severity).toBe("down");
    expect(shouldAlert(report)).toBe(true);
    expect(tok?.detail.toLowerCase()).toContain("refresh");
    expect(tok?.detail).toContain("14014");
  });

  test("a refresh that has gone stale (cron stopped writing successes) is a serious alert", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: {
        ...healthy.zalo,
        tokenExpiresAtMs: NOW + 60 * HOUR,
        refresh: { lastSuccessAtMs: NOW - 10 * HOUR, latestRunFailed: false, latestError: null },
      },
    });
    expect(report.checks.find((c) => c.name === "zalo-token")?.severity).toBe("down");
    expect(report.alerts.join(" ").toLowerCase()).toContain("refresh");
  });

  test("a mid-life token with a recent successful refresh is ok (no false alarm)", () => {
    // Regression: the prod report flagged a 22h-out token as down even though
    // the 4h refresh cron was succeeding. It must be ok.
    const report = buildHealthReport({
      ...healthy,
      zalo: {
        ...healthy.zalo,
        tokenExpiresAtMs: NOW + 22 * HOUR,
        refresh: { lastSuccessAtMs: NOW - 1 * HOUR, latestRunFailed: false, latestError: null },
      },
    });
    expect(report.checks.find((c) => c.name === "zalo-token")?.severity).toBe("ok");
    expect(shouldAlert(report)).toBe(false);
  });

  test("a token genuinely near expiry is a serious alert even if the last refresh looked ok (backstop)", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: {
        ...healthy.zalo,
        tokenExpiresAtMs: NOW + 2 * HOUR, // below the down backstop
        refresh: { lastSuccessAtMs: NOW - 1 * HOUR, latestRunFailed: false, latestError: null },
      },
    });
    const tok = report.checks.find((c) => c.name === "zalo-token");
    expect(tok?.severity).toBe("down");
    expect(tok?.detail.toLowerCase()).toContain("expires");
  });

  test("a token in the warn band (refresh ok) warns without paging", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: {
        ...healthy.zalo,
        tokenExpiresAtMs: NOW + 5 * HOUR, // between down backstop and warn ceiling
        refresh: { lastSuccessAtMs: NOW - 1 * HOUR, latestRunFailed: false, latestError: null },
      },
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

  test("no refresh history yet (fresh boot) is treated as ok, not a false alarm", () => {
    const report = buildHealthReport({
      ...healthy,
      zalo: {
        ...healthy.zalo,
        tokenExpiresAtMs: NOW + 5 * 24 * HOUR,
        refresh: { lastSuccessAtMs: null, latestRunFailed: false, latestError: null },
      },
    });
    expect(report.checks.find((c) => c.name === "zalo-token")?.severity).toBe("ok");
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
      zalo: { ...healthy.zalo, tokenExpiresAtMs: NOW + 5 * HOUR }, // warn band
    });
    expect(report.checks.some((c) => c.severity === "warn")).toBe(true);
    expect(shouldAlert(report)).toBe(false);
  });

  test("alerts list contains one entry per down check across all dimensions", () => {
    const report = buildHealthReport({
      ...healthy,
      services: [{ name: "db", up: false }],
      crawler: { lastSuccessStartedAtMs: NOW - 60 * MIN },
      zalo: {
        delivered24h: 1,
        failed24h: 19,
        tokenExpiresAtMs: null,
        refresh: { lastSuccessAtMs: NOW - 1 * HOUR, latestRunFailed: false, latestError: null },
      },
      notify: { lastSuccessfulSendAtMs: NOW - 30 * 24 * HOUR }, // silent for a month too
      schedulerUptimeSeconds: 30 * 3600,
    });
    // db down + crawler + zalo-delivery + zalo-token + notify-activity + daily-reset = 6
    expect(report.alerts.length).toBe(6);
    expect(report.healthy).toBe(false);
  });
});

describe("DEFAULT_THRESHOLDS", () => {
  test("exposes the documented ceilings", () => {
    expect(DEFAULT_THRESHOLDS.crawlerStaleMs).toBe(45 * MIN);
    expect(DEFAULT_THRESHOLDS.tokenRefreshStaleDownMs).toBe(9 * HOUR);
    expect(DEFAULT_THRESHOLDS.tokenDownMs).toBe(3 * HOUR);
    expect(DEFAULT_THRESHOLDS.notifySilenceDownMs).toBe(3 * 24 * HOUR);
    expect(DEFAULT_THRESHOLDS.resetMaxUptimeSeconds).toBe(26 * 3600);
    expect(DEFAULT_THRESHOLDS.prescriptionSilenceDownMs).toBe(72 * HOUR);
    expect(DEFAULT_THRESHOLDS.crawlerCrashLoopDown).toBe(6);
    expect(DEFAULT_THRESHOLDS.vietmisLoginFailuresDown).toBe(2);
    expect(DEFAULT_THRESHOLDS.diskUsageDown).toBe(85);
    expect(DEFAULT_THRESHOLDS.diskUsageWarn).toBe(75);
  });
});
