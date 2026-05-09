/**
 * F8 — drainer must not silently cap at 100 events.
 *
 * runPendingPrescriptionDeliveries calls getPendingEvents without a limit,
 * which falls back to the default cap of 100 in shared/db/workflows.ts. After
 * any backlog (server downtime, mass migration) the drainer will process only
 * 100 events per 5-min cron tick, leaving the rest 'pending'. The drain runner
 * must accept and forward an explicit limit so callers can size for backlogs.
 *
 * Run: npx vitest run --project=unit tests/unit/workflows/drain-limit.test.ts
 */

import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("../../../src/shared/db/workflows", () => ({
  getPendingEvents: vi.fn(async () => []),
}));

vi.mock("../../../src/services/workflows/handle-prescription-delivery", () => ({
  handlePrescriptionDelivery: vi.fn(async () => undefined),
}));

vi.mock("../../../src/services/workflows/handle-return-reminder", () => ({
  handleReturnReminder: vi.fn(async () => undefined),
}));

vi.mock("../../../src/services/workflows/handle-post-checkup", () => ({
  handlePostCheckup: vi.fn(async () => undefined),
}));

import { getPendingEvents } from "../../../src/shared/db/workflows";
import {
  runPendingPrescriptionDeliveries,
  runPendingReturnReminders,
  runPendingPostCheckups,
} from "../../../src/services/workflows/run-workflow";

const mockGet = getPendingEvents as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockGet.mockClear();
  mockGet.mockImplementation(async () => []);
});

describe("runPendingPrescriptionDeliveries — drain limit (F8)", () => {
  test("forwards an explicit limit option to getPendingEvents", async () => {
    await runPendingPrescriptionDeliveries({ limit: 1000 });

    expect(mockGet).toHaveBeenCalledTimes(1);
    const opts = mockGet.mock.calls[0]?.[1] as { limit?: number };
    expect(opts.limit).toBe(1000);
  });

  test("default limit when none specified is at least 500", async () => {
    // Default must be high enough to drain a real backlog without needing many
    // 5-minute cron passes.
    await runPendingPrescriptionDeliveries();

    expect(mockGet).toHaveBeenCalledTimes(1);
    const opts = mockGet.mock.calls[0]?.[1] as { limit?: number };
    expect(opts.limit ?? 0).toBeGreaterThanOrEqual(500);
  });
});

describe("runPendingReturnReminders — drain limit (F8)", () => {
  test("forwards limit to both new and legacy event-type queries", async () => {
    await runPendingReturnReminders({ limit: 750 });

    // both return_reminder and the legacy appointment_reminder drain
    const limits = mockGet.mock.calls.map((c) => (c[1] as { limit?: number }).limit);
    expect(limits.length).toBeGreaterThanOrEqual(1);
    expect(limits.every((l) => l === 750)).toBe(true);
  });
});

describe("runPendingPostCheckups — drain limit (F8)", () => {
  test("forwards limit", async () => {
    await runPendingPostCheckups({ limit: 250 });

    const opts = mockGet.mock.calls[0]?.[1] as { limit?: number };
    expect(opts.limit).toBe(250);
  });
});
