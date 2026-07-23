/**
 * notify-reroute.test.ts — producer debug-agnosticism proof (R1: DB purity).
 *
 * The debug send-reroute moved OUT of the producers to the single delivery seam
 * (services/delivery/debug-deliver.ts). Producers must therefore be completely
 * debug-agnostic: every outbox row they enqueue carries the ORIGINAL patient / admin
 * recipient, whether or not a debug override is configured. This guarantees R1 — a
 * cloned-prod DB's persisted outbox_messages never absorb the override; the override
 * is applied only in-flight at send time.
 *
 * These tests set a debug override via the config mock and assert the enqueued payload
 * IGNORES it (real recipient every time). The reroute-to-override / log-skip behaviour
 * is proven separately in tests/unit/delivery/debug-deliver.test.ts.
 *
 * Run: npx vitest run --project=unit tests/unit/workflows/notify-reroute.test.ts
 */

import { describe, test, expect, vi, beforeEach } from "vitest";
import type { Queryable } from "../../../src/db/client";

// ── Mutable debug-override state (read at handler call time via getters) ──────
// Producers should NEVER read these now — set them non-null to prove they are ignored.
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
        zaloSendEnabled: false,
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
// ONLY — proving it never absorbs a rerouted phone/zaloId.
const EXPECTED_PRESC_DEDUP = "workflow_event:DT260225004:prescription_delivery";

describe("handlePrescriptionDelivery — producer is debug-agnostic (R1)", () => {
  test("no override → destination = real patient, dedup_key stable", async () => {
    await handlePrescriptionDelivery(makeEvent());

    expect(enqueueCalls).toHaveLength(1);
    const spec = enqueueCalls[0]!;
    expect(spec.dedupKey).toBe(EXPECTED_PRESC_DEDUP);
    expect(spec.channel).toBe("zbs");
    expect(spec.payload.recipient.phone).toBe(REAL_PHONE);
    expect(spec.payload.recipient.zaloId).toBeNull();
  });

  test("phone override present → IGNORED; payload still carries the real patient phone", async () => {
    debugState.notifyOverridePhone = "0900000000";

    await handlePrescriptionDelivery(makeEvent());

    expect(enqueueCalls).toHaveLength(1);
    const spec = enqueueCalls[0]!;
    expect(spec.dedupKey).toBe(EXPECTED_PRESC_DEDUP);
    expect(spec.channel).toBe("zbs");
    expect(spec.payload.recipient.phone).toBe(REAL_PHONE);          // NOT the override
    expect(spec.payload.recipient.zaloId).toBeNull();
  });

  test("zaloId override present → IGNORED; payload still carries the real patient recipient", async () => {
    debugState.notifyOverrideZaloId = "OA_UID_DEBUG";

    await handlePrescriptionDelivery(makeEvent());

    expect(enqueueCalls).toHaveLength(1);
    const spec = enqueueCalls[0]!;
    expect(spec.dedupKey).toBe(EXPECTED_PRESC_DEDUP);
    expect(spec.channel).toBe("zbs");                              // original had no zaloId → ZBS
    expect(spec.payload.recipient.phone).toBe(REAL_PHONE);
    expect(spec.payload.recipient.zaloId).toBeNull();              // real uid was null; override ignored
  });

  test("no real recipient → terminal fail before any enqueue (override never resurrects it)", async () => {
    debugState.notifyOverridePhone = "0900000000";

    await handlePrescriptionDelivery(makeEvent({
      client_phone_normalized: null,
      client_zalo_contact_id:  null,
    }));

    expect(enqueueCalls).toHaveLength(0);
  });
});

// ── booking.ts patient scheduleConfirm (admin fan-out excluded via adminUids=[]) ──
describe("enqueueBookingConfirms — producer is debug-agnostic (patient scheduleConfirm)", () => {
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
  // dedup_key now folds in the booking slot (scheduled_at epoch-ms) so a same-day
  // rebook to a NEW time re-notifies instead of colliding (Bug #3).
  const EXPECTED_BOOKING_DEDUP = `appointment:appt-123:confirm:${details.scheduled_at.getTime()}`;

  test("no override → patient dest = real phone via ZBS, dedup_key stable", async () => {
    await enqueueBookingConfirms(fakeExec, saved, details, []);

    expect(enqueueCalls).toHaveLength(1);
    const spec = enqueueCalls[0]!;
    expect(spec.dedupKey).toBe(EXPECTED_BOOKING_DEDUP);
    expect(spec.channel).toBe("zbs");
    expect(spec.payload.recipient.phone).toBe(REAL_PHONE);
    expect(spec.payload.recipient.zaloId).toBeNull();
  });

  test("phone override present → IGNORED; patient dest is still the real phone", async () => {
    debugState.notifyOverridePhone = "0900000000";

    await enqueueBookingConfirms(fakeExec, saved, details, []);

    expect(enqueueCalls).toHaveLength(1);
    const spec = enqueueCalls[0]!;
    expect(spec.dedupKey).toBe(EXPECTED_BOOKING_DEDUP);
    expect(spec.channel).toBe("zbs");
    expect(spec.payload.recipient.phone).toBe(REAL_PHONE);         // NOT the override
    expect(spec.payload.recipient.zaloId).toBeNull();
  });
});

// ── booking.ts admin fan-out — producer is debug-agnostic ─────────────────────
// The "never contact the real doctor in a debug build" protection now lives at the
// delivery seam (debug-deliver): admin_notify oa_text is log-skipped or rerouted there.
// The PRODUCER always enqueues the REAL admin uid (R1 — the outbox row is authoritative,
// original-recipient state). These prove the producer ignores the override entirely.
describe("enqueueBookingConfirms — producer is debug-agnostic (admin fan-out)", () => {
  const fakeExec: Queryable = {
    query: (async () => ({ rows: [], rowCount: 0 })) as unknown as Queryable["query"],
  };
  const saved = { id: "appt-777", confirmation_id: 3 };
  const details = {
    customer_name:   "Test Patient",
    phone:           REAL_PHONE,
    scheduled_at:    new Date("2026-05-15T02:00:00.000Z"),
    symptoms:        "đau lưng",
    additional_help: null,
  };
  const ADMIN_A = "1111111111111111111";
  const ADMIN_B = "2222222222222222222";
  // Booking slot folded into the admin dedup_key (Bug #3) — same epoch as details above.
  const SLOT = details.scheduled_at.getTime();

  function adminRows(): CapturedEnqueue[] {
    return enqueueCalls.filter((c) => c.dedupKey.startsWith("admin_notify:"));
  }

  test("no override → admin recipient is the REAL uid, channel 'oa', dedup keyed on original uid", async () => {
    await enqueueBookingConfirms(fakeExec, saved, details, [ADMIN_A, ADMIN_B]);

    const admins = adminRows();
    expect(admins).toHaveLength(2);
    expect(admins[0]!.dedupKey).toBe(`admin_notify:${saved.id}:${ADMIN_A}:0:${SLOT}`);
    expect(admins[0]!.channel).toBe("oa");
    expect(admins[0]!.payload.recipient.zaloId).toBe(ADMIN_A);
    expect(admins[1]!.dedupKey).toBe(`admin_notify:${saved.id}:${ADMIN_B}:0:${SLOT}`);
    expect(admins[1]!.channel).toBe("oa");
    expect(admins[1]!.payload.recipient.zaloId).toBe(ADMIN_B);
  });

  test("zaloId override present → IGNORED; admin recipient is still the REAL uid", async () => {
    debugState.notifyOverrideZaloId = "OA_UID_DEBUG";

    await enqueueBookingConfirms(fakeExec, saved, details, [ADMIN_A, ADMIN_B]);

    const admins = adminRows();
    expect(admins).toHaveLength(2);
    expect(admins[0]!.payload.recipient.zaloId).toBe(ADMIN_A);     // NOT the override
    expect(admins[1]!.payload.recipient.zaloId).toBe(ADMIN_B);
    expect(admins.every((c) => c.payload.recipient.zaloId !== "OA_UID_DEBUG")).toBe(true);
  });

  test("phone-only override present → IGNORED; admin_notify still enqueued to the real uid", async () => {
    debugState.notifyOverridePhone = "0900000000";

    await enqueueBookingConfirms(fakeExec, saved, details, [ADMIN_A]);

    const admins = adminRows();
    expect(admins).toHaveLength(1);
    expect(admins[0]!.payload.recipient.zaloId).toBe(ADMIN_A);
  });
});
