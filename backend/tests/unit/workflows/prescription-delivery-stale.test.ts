/**
 * prescription-delivery-stale.test.ts — the stale × revisit decision matrix.
 *
 * A stale prescription (created >24h ago) NEVER sends a late exam-confirm, but the
 * revisit reminder must still fire if the (absolute) revisit date is still upcoming.
 * This proves the stale × revisit matrix in handle-prescription-delivery.ts:
 *
 *   notifications | age    | revisit          | exam-confirm | return_reminder | status
 *   off           | —      | —                | no           | no              | skipped
 *   on            | fresh  | upcoming         | yes          | yes             | done
 *   on            | fresh  | passed           | yes          | yes             | done
 *   on            | fresh  | null             | yes (fallbk) | no              | done
 *   on            | stale  | today (VN)       | NO           | YES             | skipped
 *   on            | stale  | upcoming         | NO           | YES             | skipped
 *   on            | stale  | passed           | no           | no              | skipped
 *   on            | stale  | null             | no           | no              | skipped
 *
 * Boundary: "today (VN)" counts as upcoming (>= today midnight VN), so its reminder
 * lands a day in the past and fires on the next outbox pass.
 * Plus: a stale+upcoming row whose reminder scheduling throws is marked 'failed'
 * (idempotent create makes the F4 re-drive safe; no message was sent).
 *
 * Run: npx vitest run --project=unit tests/unit/workflows/prescription-delivery-stale.test.ts
 */

import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const dbState = {
  notificationsEnabled: true,
  prescRow: {
    effective_created_at: new Date(Date.now() - 1 * HOUR),
    doctor_name: "BS Test",
  } as { effective_created_at: Date | null; doctor_name: string | null },
};

const eventStatus: Record<string, { status: string; error?: string }> = {};
const fakeTxClient = { query: vi.fn(async () => ({ rows: [], rowCount: 1 })) };

vi.mock("../../../src/db/client", () => ({
  query: vi.fn(async () => ({ rows: [dbState.prescRow], rowCount: 1 })),
  withTransaction: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => fn(fakeTxClient)),
}));

vi.mock("../../../src/shared/db/notifications", () => ({
  isNotificationsEnabled: vi.fn(async () => dbState.notificationsEnabled),
}));

vi.mock("../../../src/shared/db/workflows", () => ({
  markEventRunning: vi.fn(async (id: string) => { eventStatus[id] = { status: "running" }; }),
  markEventDone:    vi.fn(async (id: string) => { eventStatus[id] = { status: "done" }; }),
  markEventFailed:  vi.fn(async (id: string, err: string) => { eventStatus[id] = { status: "failed", error: err }; }),
  markEventSkipped: vi.fn(async (id: string) => { eventStatus[id] = { status: "skipped" }; }),
  createWorkflowEvent: vi.fn(async () => "return-reminder-id"),
}));

vi.mock("../../../src/shared/db/outbox", () => ({
  enqueueOutbox: vi.fn(async () => "outbox-id"),
  buildDedupKey: (t: string, i: string, s: string) => `${t}:${i}:${s}`,
}));

import {
  markEventDone,
  markEventFailed,
  markEventSkipped,
  createWorkflowEvent,
} from "../../../src/shared/db/workflows";
import { enqueueOutbox } from "../../../src/shared/db/outbox";
import { handlePrescriptionDelivery } from "../../../src/services/workflows/handle-prescription-delivery";

const mockMarkDone    = markEventDone       as unknown as ReturnType<typeof vi.fn>;
const mockMarkFailed  = markEventFailed     as unknown as ReturnType<typeof vi.fn>;
const mockMarkSkipped = markEventSkipped    as unknown as ReturnType<typeof vi.fn>;
const mockCreateEvt   = createWorkflowEvent as unknown as ReturnType<typeof vi.fn>;
const mockEnqueue     = enqueueOutbox       as unknown as ReturnType<typeof vi.fn>;

function makeEvent(overrides: Partial<Record<string, unknown>> = {}): never {
  return {
    id: "evt-001",
    workflow_id: "wf-001",
    prescription_code: "DT260225004",
    event_type: "prescription_delivery",
    payload: { next_exam_date_iso: new Date(Date.now() + 7 * DAY).toISOString() },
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

const STALE = new Date(Date.now() - 48 * HOUR);   // created 2 days ago → stale
const FRESH = new Date(Date.now() - 1 * HOUR);    // created 1h ago → fresh

beforeEach(() => {
  Object.keys(eventStatus).forEach((k) => delete eventStatus[k]);
  [mockMarkDone, mockMarkFailed, mockMarkSkipped, mockEnqueue].forEach((m) => m.mockClear());
  mockCreateEvt.mockClear();
  mockCreateEvt.mockImplementation(async () => "return-reminder-id");
  dbState.notificationsEnabled = true;
  dbState.prescRow = { effective_created_at: FRESH, doctor_name: "BS Test" };
});

// Some cases freeze the clock (vi.setSystemTime) to pin "today"; always restore.
afterEach(() => {
  vi.useRealTimers();
});

describe("prescription-delivery stale × revisit matrix", () => {
  test("notifications OFF → skipped, no exam-confirm, no reminder", async () => {
    dbState.notificationsEnabled = false;
    await handlePrescriptionDelivery(makeEvent());
    expect(mockMarkSkipped).toHaveBeenCalledWith("evt-001");
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockCreateEvt).not.toHaveBeenCalled();
    expect(eventStatus["evt-001"]?.status).toBe("skipped");
  });

  test("fresh + revisit upcoming → exam-confirm enqueued + reminder scheduled + done", async () => {
    dbState.prescRow = { effective_created_at: FRESH, doctor_name: "BS Test" };
    await handlePrescriptionDelivery(makeEvent());
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    expect(mockMarkDone).toHaveBeenCalled();
    expect(mockCreateEvt).toHaveBeenCalledTimes(1);
    expect(mockCreateEvt.mock.calls[0]![0]).toMatchObject({ eventType: "return_reminder" });
    expect(mockMarkSkipped).not.toHaveBeenCalled();
    expect(eventStatus["evt-001"]?.status).toBe("done");
  });

  test("STALE + revisit upcoming → NO exam-confirm, reminder STILL scheduled, skipped", async () => {
    dbState.prescRow = { effective_created_at: STALE, doctor_name: "BS Test" };
    await handlePrescriptionDelivery(makeEvent({
      payload: { next_exam_date_iso: new Date(Date.now() + 6 * DAY).toISOString() },
    }));
    expect(mockEnqueue).not.toHaveBeenCalled();                 // late exam-confirm denied
    expect(mockCreateEvt).toHaveBeenCalledTimes(1);             // reminder still queued
    expect(mockCreateEvt.mock.calls[0]![0]).toMatchObject({ eventType: "return_reminder" });
    expect(mockMarkSkipped).toHaveBeenCalledWith("evt-001");
    expect(mockMarkFailed).not.toHaveBeenCalled();
    expect(eventStatus["evt-001"]?.status).toBe("skipped");
  });

  test("STALE + revisit already passed → full skip, no reminder", async () => {
    dbState.prescRow = { effective_created_at: STALE, doctor_name: "BS Test" };
    await handlePrescriptionDelivery(makeEvent({
      payload: { next_exam_date_iso: new Date(Date.now() - 2 * DAY).toISOString() },
    }));
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockCreateEvt).not.toHaveBeenCalled();
    expect(mockMarkSkipped).toHaveBeenCalledWith("evt-001");
    expect(eventStatus["evt-001"]?.status).toBe("skipped");
  });

  test("STALE + revisit null → full skip, no reminder", async () => {
    dbState.prescRow = { effective_created_at: STALE, doctor_name: "BS Test" };
    await handlePrescriptionDelivery(makeEvent({ payload: { next_exam_date_iso: null } }));
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockCreateEvt).not.toHaveBeenCalled();
    expect(mockMarkSkipped).toHaveBeenCalledWith("evt-001");
    expect(eventStatus["evt-001"]?.status).toBe("skipped");
  });

  test("STALE + upcoming but reminder scheduling throws → failed (F4 re-drive)", async () => {
    dbState.prescRow = { effective_created_at: STALE, doctor_name: "BS Test" };
    mockCreateEvt.mockImplementation(async () => { throw new Error("db hiccup"); });
    await handlePrescriptionDelivery(makeEvent());
    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockMarkFailed).toHaveBeenCalledTimes(1);
    expect(mockMarkSkipped).not.toHaveBeenCalled();
    expect(eventStatus["evt-001"]?.status).toBe("failed");
  });

  // ── Boundary + fresh-path coverage (review follow-ups) ─────────────────────

  test("STALE + revisit today (VN) → counts as upcoming, reminder still scheduled", async () => {
    // Same-day revisit: reminderDate = revisit − 1 day lands in the past, so the
    // return_reminder is created with a past scheduled_at and fires on the next
    // outbox pass (intended "fires immediately"). isRevisitUpcoming uses >= today
    // VN midnight, so today must NOT be treated as already-passed.
    //
    // Freeze the clock so the test and the handler observe the SAME "now": with a
    // live clock the revisit (captured in setup) and the handler's Date.now() can
    // straddle VN midnight, flipping the >= boundary and flaking. 09:00Z = 16:00 VN,
    // mid-day, and the frozen instant makes prescCreatedAt reliably >24h stale.
    const frozen = new Date("2026-06-15T09:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });   // mock Date only; leave real timers intact
    vi.setSystemTime(frozen);
    dbState.prescRow = {
      effective_created_at: new Date(frozen.getTime() - 48 * HOUR),
      doctor_name: "BS Test",
    };
    await handlePrescriptionDelivery(makeEvent({
      payload: { next_exam_date_iso: frozen.toISOString() },
    }));
    expect(mockEnqueue).not.toHaveBeenCalled();                 // late exam-confirm denied
    expect(mockCreateEvt).toHaveBeenCalledTimes(1);             // reminder still queued
    expect(mockCreateEvt.mock.calls[0]![0]).toMatchObject({ eventType: "return_reminder" });
    expect(mockMarkSkipped).toHaveBeenCalledWith("evt-001");
    expect(mockMarkFailed).not.toHaveBeenCalled();
    expect(eventStatus["evt-001"]?.status).toBe("skipped");
  });

  test("FRESH + revisit null → exam-confirm with fallback date, NO reminder, done", async () => {
    // Not stale, so the exam-confirm goes out with the +N-day placeholder; the fake
    // fallback date means no downstream return_reminder is scheduled.
    dbState.prescRow = { effective_created_at: FRESH, doctor_name: "BS Test" };
    await handlePrescriptionDelivery(makeEvent({ payload: { next_exam_date_iso: null } }));
    expect(mockEnqueue).toHaveBeenCalledTimes(1);               // exam-confirm still sent
    expect(mockMarkDone).toHaveBeenCalled();
    expect(mockCreateEvt).not.toHaveBeenCalled();               // no reminder (fallback is fake)
    expect(mockMarkSkipped).not.toHaveBeenCalled();
    expect(eventStatus["evt-001"]?.status).toBe("done");
  });

  test("FRESH + revisit already passed → exam-confirm + reminder still scheduled, done", async () => {
    // A real (non-fallback) revisit date exists, so even though it's in the past the
    // handler enqueues the exam-confirm AND schedules the reminder (past scheduled_at
    // → fires on the next outbox pass). Distinct from the STALE+passed full-skip row.
    dbState.prescRow = { effective_created_at: FRESH, doctor_name: "BS Test" };
    await handlePrescriptionDelivery(makeEvent({
      payload: { next_exam_date_iso: new Date(Date.now() - 2 * DAY).toISOString() },
    }));
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    expect(mockMarkDone).toHaveBeenCalled();
    expect(mockCreateEvt).toHaveBeenCalledTimes(1);
    expect(mockCreateEvt.mock.calls[0]![0]).toMatchObject({ eventType: "return_reminder" });
    expect(eventStatus["evt-001"]?.status).toBe("done");
  });
});
