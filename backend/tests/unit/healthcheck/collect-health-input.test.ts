/**
 * Fail-loud regression (BUG #5) at the collector layer: prove that when the heavier
 * failure-signal SQL reads THROW — the partial DB degradation where `SELECT 1` still
 * succeeds but `scheduler_run_log` / `patient_workflow_events` / `outbox_messages`
 * queries error (corrupt index, statement_timeout, lock, permission drift) —
 * collectHealthInput maps each affected dimension to the `null` sentinel and
 * buildHealthReport => healthy=false, instead of silently reporting healthy.
 *
 * probes.ts's DB dependency (`query`) is mocked to succeed only for the `SELECT 1`
 * liveness probe and throw for every other statement. The remaining external deps
 * (redis, http probes, scheduler-log, token expiry, statfs) are stubbed benign so the
 * ONLY failures are the five failure-signal collectors under test.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";

// ── Mock probes.ts's dependencies BEFORE importing it (vi.mock is hoisted) ──

vi.mock("../../../src/db/client", () => ({
  // Succeeds only for the trivial liveness probe; every heavier read throws — the
  // exact "SELECT 1 lives, real tables error" partial-degradation shape.
  query: vi.fn(async (sql: string) => {
    if (/^\s*SELECT\s+1\b/i.test(sql)) return { rows: [{ "?column?": 1 }], rowCount: 1 };
    throw new Error("relation is corrupt (simulated partial DB degradation)");
  }),
}));

vi.mock("../../../src/shared/db/scheduler-log", () => ({
  getLastSuccessfulJobRun: vi.fn(async () => null),
}));

vi.mock("../../../src/shared/zalo/auth", () => ({
  // Healthy token expiry so zalo-token can only go down via the refresh sentinel.
  getTokenExpiry: vi.fn(async () => new Date(Date.now() + 22 * 60 * 60 * 1000)),
}));

vi.mock("ioredis", () => {
  class FakeRedis {
    on(): this { return this; }
    async connect(): Promise<void> {}
    async ping(): Promise<string> { return "PONG"; }
    disconnect(): void {}
  }
  return { default: FakeRedis };
});

vi.mock("node:fs/promises", () => ({
  statfs: vi.fn(async () => ({ blocks: 100, bavail: 60, bfree: 60 })),
}));

import { collectHealthInput, type ProbeTargets } from "../../../src/services/healthcheck/probes";
import { buildHealthReport } from "../../../src/services/healthcheck/report";

const TARGETS: ProbeTargets = {
  schedulerHealthUrl: "http://scheduler/health",
  minioHealthUrl: "http://minio/health",
  nocodbHealthUrl: "http://nocodb/health",
  apiHealthUrl: "http://api/health",
  redisUrl: "redis://localhost:6379",
  diskPath: "/",
};

beforeEach(() => {
  // Every HTTP probe answers 2xx so service liveness is up and only the SQL
  // failure-signal collectors fail.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, json: async () => ({ uptimeSeconds: 100 }) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("BUG #5 — collectHealthInput fails loud when failure-signal collectors throw", () => {
  test("each thrown collector maps to the null sentinel (not a healthy default)", async () => {
    const input = await collectHealthInput(TARGETS);

    // db liveness (SELECT 1) still up — the total-outage path is intact.
    expect(input.services.find((s) => s.name === "db")?.up).toBe(true);

    // The five failure-signal slices must be null (collector threw), never their
    // healthy default (0 / {failures:0} / {latestRunFailed:false}).
    expect(input.crawler.consecutiveFailures).toBeNull();
    expect(input.vietmisLogin).toBeNull();
    expect(input.outbox?.deadLetter24h).toBeNull();
    expect(input.zalo.refresh).toBeNull();
    expect(input.zalo.delivered24h).toBeNull();
    expect(input.zalo.failed24h).toBeNull();
  });

  test("buildHealthReport => healthy=false with those dimensions down", async () => {
    const input = await collectHealthInput(TARGETS);
    const report = buildHealthReport(input);

    expect(report.healthy).toBe(false);
    const down = new Set(report.checks.filter((c) => c.severity === "down").map((c) => c.name));
    expect(down).toContain("crawler-crash-loop");
    expect(down).toContain("vietmis-login");
    expect(down).toContain("outbox-deadletter");
    expect(down).toContain("zalo-token");
    expect(down).toContain("zalo-delivery");
  });
});
