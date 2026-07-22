/**
 * notify-reroute.test.ts — stub S1b wiring proof.
 *
 * Proves that the debug-only recipient reroute (routeRecipient, wired at every
 * patient-facing send site) redirects ONLY the destination while leaving the
 * idempotency / dedup_key derived from the stable aggregate id untouched:
 *
 *   - RELEASE default (config.debug.* null → passthrough): the outbox row's
 *     destination is the REAL patient and the dedup_key is byte-identical to the
 *     pre-S1b behaviour (regression guard).
 *   - DEBUG with a phone-only override: the destination becomes the override phone
 *     via the ZBS channel (routed.zaloId → null forces 'zbs'), dedup_key UNCHANGED.
 *   - DEBUG with a zaloId override: channel flips to 'oa' and the payload carries
 *     the override uid — proving `routed.*` drives BOTH channel + payload.
 *
 * config is mocked via importActual so every real field (zalo/db/…) is preserved
 * and only `config.debug` is overridden with a mutable state toggled per test.
 *
 * Run: npx vitest run --project=unit tests/unit/workflows/notify-reroute.test.ts
 */

import { describe, test, expect, vi, beforeEach } from "vitest";
import type { Queryable } from "../../../src/db/client";

// ── Mutable debug-override state (read at handler call time via getters) ──────
const debugState: { notifyOverrideZaloId: string | null; notifyOverridePhone: string | null } = {
  notifyOverrideZaloId: null,
  notifyOverridePhone:  null,
};

vi.mock("../../../src/shared/config", async () => {
  const actual = await vi.importActual<typeof import("../../../src/shared/config")>(
    "../../../src/shared/config",
  );
  return {
    ...actual,
    config: {
      ...actual.config,
      debug: {
        get notifyOverrideZaloId(): string | null { return debugState.notifyOverrideZaloId; },
        get notifyOverridePhone(): string | null { return debugState.notifyOverridePhone; },
        get notifyOverrideEmail(): string | null { return null; },
      },
    },
  };
});

// ── Captured outbox enqueues (structural subset of the real enqueue spec) ────
interface CapturedEnqueue {
  dedupKey: string;
  channel:  string;
  payload:  { recipient: { phone: string | null; zaloId: string | null } };
}
const enqueueCalls: CapturedEnqueue[] = [];

const dbState = {
  notificationsEnabled: true,
  prescRow: {
    effective_created_at: new Date(Date.now() - 60 * 60 * 1000), // 1h ago — never trips the 24h stale guard
    doctor_name:          "BS Test",
  } as { effective_created_at: Date | null; doctor_name: string | null },
};

const fakeTxClient = { query: vi.fn(async () => ({ rows: [], rowCount: 1 })) };

vi.mock("../../../src/db/client", () => ({
  query: vi.fn(async () => ({ rows: [dbState.prescRow], rowCount: 1 })),
  withTransaction: vi.fn(async (fn: (c: unknown) => Promise<unknown>) => fn(fakeTxClient)),
}));

vi.mock("../../../src/shared/db/notifications", () => ({
  isNotificationsEnabled: vi.fn(async () => dbState.notificationsEnabled),
}));

vi.mock("../../../src/shared/db/workflows", () => ({
  markEventRunning: vi.fn(async () => {}),
  markEventDone:    vi.fn(async () => {}),
  markEventFailed:  vi.fn(async () => {}),
  markEventSkipped: vi.fn(async () => {}),
  createWorkflowEvent: vi.fn(async () => "next-event-id"),
}));

// Keep the REAL buildDedupKey (so "dedup unchanged" is a real assertion), mock only enqueueOutbox.
vi.mock("../../../src/shared/db/outbox", async () => {
  const actual = await vi.importActual<typeof import("../../../src/shared/db/outbox")>(
    "../../../src/shared/db/outbox",
  );
  return {
    ...actual,
    enqueueOutbox: vi.fn(async (spec: CapturedEnqueue) => { enqueueCalls.push(spec); return "outbox-id"; }),
  };
});

import { handlePrescriptionDelivery } from "../../../src/services/workflows/handle-prescription-delivery";
import { enqueueBookingConfirms }      from "../../../src/shared/db/booking";

const REAL_PHONE = "+84900000000";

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
    client_phone_normalized: REAL_PHONE,
    client_zalo_contact_id: null,
    ...overrides,
  } as never;
}

beforeEach(() => {
  enqueueCalls.length = 0;
  debugState.notifyOverrideZaloId = null;
  debugState.notifyOverridePhone  = null;
  dbState.notificationsEnabled = true;
  dbState.prescRow = {
    effective_created_at: new Date(Date.now() - 60 * 60 * 1000),
    doctor_name: "BS Test",
  };
});

// The stable dedup_key is a function of (aggregate_type, prescription_code, event_type)
// ONLY — proving it never absorbs the rerouted phone/zaloId.
const EXPECTED_PRESC_DEDUP = "workflow_event:DT260225004:prescription_delivery";

describe("handlePrescriptionDelivery — debug recipient reroute (S1b)", () => {
  test("release default (no override) → destination = real patient, dedup_key unchanged", async () => {
    await handlePrescriptionDelivery(makeEvent());

    expect(enqueueCalls).toHaveLength(1);
    const spec = enqueueCalls[0]!;
    expect(spec.dedupKey).toBe(EXPECTED_PRESC_DEDUP);
    expect(spec.channel).toBe("zbs");
    expect(spec.payload.recipient.phone).toBe(REAL_PHONE);
    expect(spec.payload.recipient.zaloId).toBeNull();
  });

  test("phone-only override → destination becomes override phone via ZBS, dedup_key UNCHANGED", async () => {
    debugState.notifyOverridePhone = "0900000000";

    await handlePrescriptionDelivery(makeEvent());

    expect(enqueueCalls).toHaveLength(1);
    const spec = enqueueCalls[0]!;
    expect(spec.dedupKey).toBe(EXPECTED_PRESC_DEDUP);              // idempotency untouched
    expect(spec.channel).toBe("zbs");                             // routed.zaloId null → ZBS
    expect(spec.payload.recipient.phone).toBe("0900000000");      // rerouted destination
    expect(spec.payload.recipient.zaloId).toBeNull();
  });

  test("zaloId override → channel flips to 'oa' and payload carries the override uid, dedup_key UNCHANGED", async () => {
    debugState.notifyOverrideZaloId = "OA_UID_DEBUG";

    await handlePrescriptionDelivery(makeEvent());

    expect(enqueueCalls).toHaveLength(1);
    const spec = enqueueCalls[0]!;
    expect(spec.dedupKey).toBe(EXPECTED_PRESC_DEDUP);
    expect(spec.channel).toBe("oa");                              // routed.zaloId set → OA
    expect(spec.payload.recipient.zaloId).toBe("OA_UID_DEBUG");
    expect(spec.payload.recipient.phone).toBeNull();              // unset override channel → not sent
  });

  test("reroute does not resurrect a patient with no real recipient (guard on real recipient)", async () => {
    debugState.notifyOverridePhone = "0900000000";

    await handlePrescriptionDelivery(makeEvent({
      client_phone_normalized: null,
      client_zalo_contact_id:  null,
    }));

    expect(enqueueCalls).toHaveLength(0);                         // terminal-fail before any enqueue
  });
});

// ── booking.ts patient scheduleConfirm (admin fan-out excluded via adminUids=[]) ──
describe("enqueueBookingConfirms — debug recipient reroute (patient scheduleConfirm)", () => {
  // exec is only threaded through to the (mocked) enqueueOutbox, never invoked here.
  // Cast is on a test-owned stub (NOT external data): Queryable["query"] is the
  // heavily-overloaded PoolClient["query"]; exec is only threaded to the mocked
  // enqueueOutbox and never actually invoked, so a no-op stub is sufficient.
  const fakeExec: Queryable = {
    query: (async () => ({ rows: [], rowCount: 0 })) as unknown as Queryable["query"],
  };
  const saved = { id: "appt-123", confirmation_id: 7 };
  const details = {
    customer_name:   "Test Patient",
    phone:           REAL_PHONE,
    scheduled_at:    new Date("2026-05-15T02:00:00.000Z"),
    symptoms:        "đau lưng",
    additional_help: null,
  };
  const EXPECTED_BOOKING_DEDUP = "appointment:appt-123:confirm";

  test("release default → patient dest = real phone via ZBS, dedup_key unchanged", async () => {
    await enqueueBookingConfirms(fakeExec, saved, details, []);

    expect(enqueueCalls).toHaveLength(1);
    const spec = enqueueCalls[0]!;
    expect(spec.dedupKey).toBe(EXPECTED_BOOKING_DEDUP);
    expect(spec.channel).toBe("zbs");
    expect(spec.payload.recipient.phone).toBe(REAL_PHONE);
    expect(spec.payload.recipient.zaloId).toBeNull();
  });

  test("phone override → patient dest = override phone via ZBS, dedup_key UNCHANGED", async () => {
    debugState.notifyOverridePhone = "0900000000";

    await enqueueBookingConfirms(fakeExec, saved, details, []);

    expect(enqueueCalls).toHaveLength(1);
    const spec = enqueueCalls[0]!;
    expect(spec.dedupKey).toBe(EXPECTED_BOOKING_DEDUP);          // keyed on saved.id, not the reroute
    expect(spec.channel).toBe("zbs");
    expect(spec.payload.recipient.phone).toBe("0900000000");
    expect(spec.payload.recipient.zaloId).toBeNull();
  });
});
