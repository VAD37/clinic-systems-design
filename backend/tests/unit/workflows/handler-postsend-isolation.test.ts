/**
 * F4 — markEventDone must not be flipped to "failed" when post-success
 * scheduling errors out.
 *
 * Sequence today:
 *   markEventRunning → zaloSend (ok) → markEventDone → createWorkflowEvent (throws)
 *                                                       → catch → markEventFailed
 * That second markEventFailed overwrites a real "done" with "failed". The new
 * always-on Step 0 drainer in incremental-prescription-refresh re-enters the
 * row on the next 5-min tick → patient receives a duplicate prescription
 * notification. Tests prove the handler keeps the row in "done" even when the
 * follow-up event scheduling fails.
 *
 * Run: npx vitest run --project=unit tests/unit/workflows/handler-postsend-isolation.test.ts
 */

import { describe, test, expect, vi, beforeEach } from "vitest";

// ── Module mocks ─────────────────────────────────────────────────────────────

const dbState = {
  notificationsEnabled: true,
  prescRow: {
    effective_created_at: new Date(Date.now() - 60 * 60 * 1000), // 1h ago — relative so it never trips the 24h stale-prescription guard
    doctor_name:          "BS Test",
  } as { effective_created_at: Date | null; doctor_name: string | null },
};

const eventStatus: Record<string, { status: string; error?: string }> = {};

vi.mock("../../../src/db/client", () => ({
  query: vi.fn(async (_sql: string, _params?: unknown[]) => ({
    rows: [dbState.prescRow],
    rowCount: 1,
  })),
}));

vi.mock("../../../src/shared/db/notifications", () => ({
  isNotificationsEnabled: vi.fn(async () => dbState.notificationsEnabled),
}));

vi.mock("../../../src/shared/db/workflows", () => ({
  markEventRunning: vi.fn(async (id: string) => { eventStatus[id] = { status: "running" }; }),
  markEventDone:    vi.fn(async (id: string) => { eventStatus[id] = { status: "done" }; }),
  markEventFailed:  vi.fn(async (id: string, err: string) => { eventStatus[id] = { status: "failed", error: err }; }),
  markEventSkipped: vi.fn(async (id: string) => { eventStatus[id] = { status: "skipped" }; }),
  // createWorkflowEvent is the failure injection target; default is success
  createWorkflowEvent: vi.fn(async () => "next-event-id"),
}));

import {
  markEventDone,
  markEventFailed,
  createWorkflowEvent,
} from "../../../src/shared/db/workflows";
import { handlePrescriptionDelivery } from "../../../src/services/workflows/handle-prescription-delivery";
import { handleReturnReminder }       from "../../../src/services/workflows/handle-return-reminder";

// Cast mocks
const mockMarkDone   = markEventDone   as unknown as ReturnType<typeof vi.fn>;
const mockMarkFailed = markEventFailed as unknown as ReturnType<typeof vi.fn>;
const mockCreateEvt  = createWorkflowEvent as unknown as ReturnType<typeof vi.fn>;

// ── Fixture event (shape matches WorkflowEventWithPatient) ──────────────────

function makeEvent(overrides: Partial<Record<string, unknown>> = {}): never {
  return {
    id: "evt-001",
    workflow_id: "wf-001",
    prescription_code: "DT260225004",
    event_type: "prescription_delivery",
    payload: { next_exam_date_iso: "2026-05-15T00:00:00.000Z" },
    status: "pending",
    scheduled_at: new Date(),
    executed_at: null,
    created_at: new Date(),
    patient_id: "01960000-0000-7000-0000-000000000001",
    patient_code: "BN260225002",
    client_full_name: "Test Patient",
    client_phone_normalized: "+84900000000",
    client_zalo_contact_id: null,
    ...overrides,
  } as never;
}

beforeEach(() => {
  Object.keys(eventStatus).forEach((k) => delete eventStatus[k]);
  mockMarkDone.mockClear();
  mockMarkFailed.mockClear();
  mockCreateEvt.mockClear();
  mockCreateEvt.mockImplementation(async () => "next-event-id");
  dbState.notificationsEnabled = true;
  dbState.prescRow = {
    effective_created_at: new Date(Date.now() - 60 * 60 * 1000), // 1h ago — relative so it never trips the 24h stale-prescription guard
    doctor_name: "BS Test",
  };
});

// ── handlePrescriptionDelivery ──────────────────────────────────────────────

describe("handlePrescriptionDelivery — post-send isolation (F4)", () => {
  test("status stays 'done' when createWorkflowEvent for return_reminder throws", async () => {
    const fakeZalo = vi.fn(async () => "msg-id-123");
    mockCreateEvt.mockImplementation(async () => {
      throw new Error("simulated DB hiccup creating return_reminder");
    });

    await handlePrescriptionDelivery(makeEvent(), fakeZalo);

    expect(fakeZalo).toHaveBeenCalledTimes(1);              // message was sent
    expect(mockMarkDone).toHaveBeenCalledWith("evt-001");   // marked done
    expect(mockMarkFailed).not.toHaveBeenCalled();          // NOT flipped to failed
    expect(eventStatus["evt-001"]?.status).toBe("done");
  });

  test("status flips to 'failed' only when zaloSend itself throws (pre-markDone)", async () => {
    const fakeZalo = vi.fn(async () => { throw new Error("ZBS down"); });

    await handlePrescriptionDelivery(makeEvent(), fakeZalo);

    expect(mockMarkDone).not.toHaveBeenCalled();
    expect(mockMarkFailed).toHaveBeenCalledTimes(1);
    expect(eventStatus["evt-001"]?.status).toBe("failed");
  });

  test("status stays 'done' even when post-send return_reminder is null-date path", async () => {
    // simulate prescription with no next_exam_date — handler returns early after markDone
    const fakeZalo = vi.fn(async () => "msg-id-123");
    const evt = makeEvent({
      payload: { next_exam_date_iso: null },
    });

    await handlePrescriptionDelivery(evt, fakeZalo);

    expect(mockMarkDone).toHaveBeenCalledWith("evt-001");
    expect(mockMarkFailed).not.toHaveBeenCalled();
    expect(eventStatus["evt-001"]?.status).toBe("done");
  });
});

// ── handleReturnReminder ────────────────────────────────────────────────────

describe("handleReturnReminder — post-send isolation (F4)", () => {
  test("status stays 'done' when post_checkup createWorkflowEvent throws", async () => {
    // make DB query return a valid next_exam_date
    const { query } = await import("../../../src/db/client");
    (query as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => ({
      rows: [{
        next_exam_date_at:    new Date(Date.now() + 3 * 86400_000), // 3 days from now
        effective_created_at: new Date(Date.now() - 60 * 60 * 1000), // 1h ago — relative so it never trips the 24h stale-prescription guard
        doctor_name:          "BS Test",
      }],
      rowCount: 1,
    }));

    const fakeZalo = vi.fn(async () => "msg-id-456");
    mockCreateEvt.mockImplementation(async () => {
      throw new Error("simulated DB hiccup creating post_checkup");
    });

    const evt = makeEvent({
      id: "evt-002",
      event_type: "return_reminder",
    });

    await handleReturnReminder(evt, fakeZalo);

    expect(fakeZalo).toHaveBeenCalledTimes(1);
    expect(mockMarkDone).toHaveBeenCalledWith("evt-002");
    expect(mockMarkFailed).not.toHaveBeenCalled();
    expect(eventStatus["evt-002"]?.status).toBe("done");
  });
});
