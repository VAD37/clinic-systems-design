/**
 * F4/F3 — markEventDone must not be flipped to "failed" when post-enqueue
 * scheduling errors out.
 *
 * Post-cutover sequence:
 *   markEventRunning → withTransaction(markEventDone + enqueueOutbox)
 *                     → createWorkflowEvent (may throw) → caught, event stays 'done'
 * The old inline zaloSend + recordSendFailure retry path is gone — the outbox is
 * the only retry stack (Invariant 1). These tests prove: (a) a post-enqueue
 * scheduling failure keeps the row 'done' (never re-driven → no duplicate send),
 * and (b) a thrown enqueue transaction marks the event 'failed', never 'done'.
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

// A fake transaction client — its query is never inspected (enqueueOutbox is mocked).
const fakeTxClient = { query: vi.fn(async () => ({ rows: [], rowCount: 1 })) };

vi.mock("../../../src/db/client", () => ({
  query: vi.fn(async (_sql: string, _params?: unknown[]) => ({
    rows: [dbState.prescRow],
    rowCount: 1,
  })),
  // Default: run the callback with a fake client (commit path). Tests override to
  // simulate a rollback by rejecting.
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
  // createWorkflowEvent is the post-enqueue failure injection target; default success
  createWorkflowEvent: vi.fn(async () => "next-event-id"),
}));

vi.mock("../../../src/shared/db/outbox", () => ({
  enqueueOutbox: vi.fn(async () => "outbox-id"),
  buildDedupKey: (t: string, i: string, s: string) => `${t}:${i}:${s}`,
}));

import { withTransaction } from "../../../src/db/client";
import {
  markEventDone,
  markEventFailed,
  createWorkflowEvent,
} from "../../../src/shared/db/workflows";
import { enqueueOutbox } from "../../../src/shared/db/outbox";
import { handlePrescriptionDelivery } from "../../../src/services/workflows/handle-prescription-delivery";
import { handleReturnReminder }       from "../../../src/services/workflows/handle-return-reminder";

// Cast mocks
const mockWithTx     = withTransaction    as unknown as ReturnType<typeof vi.fn>;
const mockMarkDone   = markEventDone       as unknown as ReturnType<typeof vi.fn>;
const mockMarkFailed = markEventFailed     as unknown as ReturnType<typeof vi.fn>;
const mockCreateEvt  = createWorkflowEvent as unknown as ReturnType<typeof vi.fn>;
const mockEnqueue    = enqueueOutbox       as unknown as ReturnType<typeof vi.fn>;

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
  mockWithTx.mockClear();
  mockWithTx.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) => fn(fakeTxClient));
  mockMarkDone.mockClear();
  mockMarkFailed.mockClear();
  mockCreateEvt.mockClear();
  mockCreateEvt.mockImplementation(async () => "next-event-id");
  mockEnqueue.mockClear();
  mockEnqueue.mockImplementation(async () => "outbox-id");
  dbState.notificationsEnabled = true;
  dbState.prescRow = {
    effective_created_at: new Date(Date.now() - 60 * 60 * 1000), // 1h ago — relative so it never trips the 24h stale-prescription guard
    doctor_name: "BS Test",
  };
});

// ── handlePrescriptionDelivery ──────────────────────────────────────────────

describe("handlePrescriptionDelivery — post-enqueue isolation (F4/F3)", () => {
  test("status stays 'done' when createWorkflowEvent for return_reminder throws", async () => {
    mockCreateEvt.mockImplementation(async () => {
      throw new Error("simulated DB hiccup creating return_reminder");
    });

    await handlePrescriptionDelivery(makeEvent());

    expect(mockEnqueue).toHaveBeenCalledTimes(1);                        // intent enqueued
    expect(mockMarkDone).toHaveBeenCalledWith("evt-001", expect.anything()); // marked done in the txn
    expect(mockMarkFailed).not.toHaveBeenCalled();                      // NOT flipped to failed
    expect(eventStatus["evt-001"]?.status).toBe("done");
  });

  test("a thrown enqueue transaction marks the event 'failed', never 'done'", async () => {
    mockWithTx.mockImplementation(async () => {
      throw new Error("simulated enqueue/commit failure");
    });

    await handlePrescriptionDelivery(makeEvent());

    expect(mockMarkDone).not.toHaveBeenCalled();     // rollback → done never persisted
    expect(mockMarkFailed).toHaveBeenCalledTimes(1);
    expect(mockCreateEvt).not.toHaveBeenCalled();    // no post-enqueue scheduling
    expect(eventStatus["evt-001"]?.status).toBe("failed");
  });

  test("no phone AND no zaloId → no-fault skip (not fail) before any enqueue", async () => {
    await handlePrescriptionDelivery(makeEvent({
      client_phone_normalized: null,
      client_zalo_contact_id: null,
    }));

    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(mockMarkDone).not.toHaveBeenCalled();
    expect(mockMarkFailed).not.toHaveBeenCalled();          // no-recipient is not a delivery failure
    expect(eventStatus["evt-001"]?.status).toBe("skipped"); // counted as neither delivered nor failed
  });

  test("status stays 'done' even when post-enqueue return_reminder is null-date path", async () => {
    // simulate prescription with no next_exam_date — handler returns early after enqueue
    const evt = makeEvent({ payload: { next_exam_date_iso: null } });

    await handlePrescriptionDelivery(evt);

    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    expect(mockMarkDone).toHaveBeenCalledWith("evt-001", expect.anything());
    expect(mockMarkFailed).not.toHaveBeenCalled();
    expect(mockCreateEvt).not.toHaveBeenCalled();   // fallback date → no downstream event
    expect(eventStatus["evt-001"]?.status).toBe("done");
  });
});

// ── handleReturnReminder ────────────────────────────────────────────────────

describe("handleReturnReminder — post-enqueue isolation (F4/F3)", () => {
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

    mockCreateEvt.mockImplementation(async () => {
      throw new Error("simulated DB hiccup creating post_checkup");
    });

    const evt = makeEvent({ id: "evt-002", event_type: "return_reminder" });

    await handleReturnReminder(evt);

    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    expect(mockMarkDone).toHaveBeenCalledWith("evt-002", expect.anything());
    expect(mockMarkFailed).not.toHaveBeenCalled();
    expect(eventStatus["evt-002"]?.status).toBe("done");
  });
});
