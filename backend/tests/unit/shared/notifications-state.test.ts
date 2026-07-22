/**
 * F3c / RISK-4 — readNotificationsState tri-state mapping (mocked DB seam, no Postgres).
 *
 * The drain-time gate needs to tell a genuine OFF from a transient settings-read failure:
 *   row.enabled === true          → "on"
 *   row present but not true       → "off"
 *   missing row                    → "off"
 *   query threw (DB error)         → "unknown"   (must DEFER, never terminally skip)
 *
 * Run: npx vitest run --project=unit tests/unit/shared/notifications-state.test.ts
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the DB seam so this stays a pure unit test (no Postgres). The mock is hoisted;
// notifications.ts imports `query` from ../../db/client.
const queryMock = vi.fn();
vi.mock("../../../src/db/client", () => ({
  query: (...args: unknown[]) => queryMock(...args),
}));

import { readNotificationsState } from "../../../src/shared/db/notifications";

beforeEach(() => {
  queryMock.mockReset();
});

describe("readNotificationsState", () => {
  it("row.enabled === true → 'on'", async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ enabled: true }] });
    expect(await readNotificationsState()).toBe("on");
  });

  it("row present but enabled=false → 'off'", async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ enabled: false }] });
    expect(await readNotificationsState()).toBe("off");
  });

  it("row present but enabled is a non-true value → 'off' (strict === true)", async () => {
    // Guard against a truthy-but-not-boolean-true value leaking through as "on".
    queryMock.mockResolvedValueOnce({ rows: [{ enabled: "true" }] });
    expect(await readNotificationsState()).toBe("off");
  });

  it("missing row → 'off'", async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    expect(await readNotificationsState()).toBe("off");
  });

  it("query throws (DB error) → 'unknown' (defer, do NOT default-off)", async () => {
    queryMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    expect(await readNotificationsState()).toBe("unknown");
  });
});
