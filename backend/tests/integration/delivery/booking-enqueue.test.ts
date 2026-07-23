import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { v7 as uuidv7 } from "uuid";
import { query, withTransaction } from "../../../src/db/client";
import { ensureOutboxTable } from "../../../src/shared/db/outbox";
import {
  insertAppointmentWithConfirms,
  enqueueBookingConfirms,
} from "../../../src/shared/db/booking";
import type { MiniAppAppointmentInsert } from "../../../src/shared/schema";

// Test-only OA uids — never collide with the real ZALO_ADMINS allowlist.
const ADMIN_A = "TESTADMIN99A";
const ADMIN_B = "TESTADMIN99B";
// Fixed test booker so afterEach can scope its cleanup. BN99/DT99-style test marker.
const TEST_UID = "TESTUID99BOOKING";
// The default booking slot, folded into every dedup_key (Bug #3 — scheduled_at epoch-ms).
const SLOT_DEFAULT = new Date("2026-08-01T09:30:00+07:00").getTime();

function sampleRow(overrides: Partial<MiniAppAppointmentInsert> = {}): MiniAppAppointmentInsert {
  return {
    id:              uuidv7(),
    zalo_user_id:    TEST_UID,
    zalo_name:       "Zalo Tester",
    name:            "Nguyen Van Test",
    phone:           "0900000000",
    address:         "907/9 Tran Hung Dao",
    symptoms:        "đau lưng",
    scheduled_at:    new Date("2026-08-01T09:30:00+07:00"),
    additional_help: null,
    ...overrides,
  };
}

async function countOutbox(dedupKey: string): Promise<number> {
  const r = await query<{ n: number }>(
    "SELECT count(*)::int AS n FROM outbox_messages WHERE dedup_key = $1",
    [dedupKey],
  );
  return r.rows[0]!.n;
}

async function countAdminRows(apptId: string): Promise<number> {
  const r = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM outbox_messages
      WHERE aggregate_type = 'admin_notify' AND aggregate_id = $1`,
    [apptId],
  );
  return r.rows[0]!.n;
}

async function countAppointments(): Promise<number> {
  const r = await query<{ n: number }>(
    "SELECT count(*)::int AS n FROM miniapp_appointments WHERE zalo_user_id = $1",
    [TEST_UID],
  );
  return r.rows[0]!.n;
}

describe("booking producer — enqueue schedule-confirm + admin-notify in the appointment transaction (F3b)", () => {
  beforeAll(async () => {
    await ensureOutboxTable();
  });

  afterEach(async () => {
    // Remove outbox rows first (they reference the appointment id), then appointments.
    // aggregate_id is TEXT (generic) but miniapp_appointments.id is UUID — cast the UUID
    // side to text so Postgres has a text = text operator (no implicit text = uuid).
    await query(
      `DELETE FROM outbox_messages
        WHERE aggregate_id IN (SELECT id::text FROM miniapp_appointments WHERE zalo_user_id = $1)`,
      [TEST_UID],
    );
    await query("DELETE FROM miniapp_appointments WHERE zalo_user_id = $1", [TEST_UID]);
  });

  it("writes the appointment row + BOTH outbox kinds atomically in one transaction", async () => {
    const saved = await withTransaction((c) =>
      insertAppointmentWithConfirms(c, sampleRow(), [ADMIN_A, ADMIN_B]),
    );

    expect(await countAppointments()).toBe(1);

    // Patient scheduleConfirm — exactly one appointment:{id}:confirm row, template payload.
    expect(await countOutbox(`appointment:${saved.id}:confirm:${SLOT_DEFAULT}`)).toBe(1);
    const confirm = await query<{ aggregate_type: string; channel: string; kind: string }>(
      `SELECT aggregate_type, channel, payload->>'kind' AS kind
         FROM outbox_messages WHERE dedup_key = $1`,
      [`appointment:${saved.id}:confirm:${SLOT_DEFAULT}`],
    );
    expect(confirm.rows[0]!.aggregate_type).toBe("appointment");
    expect(confirm.rows[0]!.channel).toBe("zbs");
    expect(confirm.rows[0]!.kind).toBe("template");

    // Admin fan-out — a short (single-chunk) notice → one :{uid}:0 oa_text row per uid.
    expect(await countOutbox(`admin_notify:${saved.id}:${ADMIN_A}:0:${SLOT_DEFAULT}`)).toBe(1);
    expect(await countOutbox(`admin_notify:${saved.id}:${ADMIN_B}:0:${SLOT_DEFAULT}`)).toBe(1);
    expect(await countAdminRows(saved.id)).toBe(2);
    const admin = await query<{ channel: string; kind: string }>(
      `SELECT channel, payload->>'kind' AS kind
         FROM outbox_messages WHERE dedup_key = $1`,
      [`admin_notify:${saved.id}:${ADMIN_A}:0:${SLOT_DEFAULT}`],
    );
    expect(admin.rows[0]!.channel).toBe("oa");
    expect(admin.rows[0]!.kind).toBe("oa_text");
  });

  it("a forced rollback leaves NO appointment row and NO outbox rows", async () => {
    const row = sampleRow();
    await expect(
      withTransaction(async (c) => {
        await insertAppointmentWithConfirms(c, row, [ADMIN_A, ADMIN_B]);
        throw new Error("forced rollback");
      }),
    ).rejects.toThrow("forced rollback");

    expect(await countAppointments()).toBe(0);
    expect(await countOutbox(`appointment:${row.id}:confirm:${SLOT_DEFAULT}`)).toBe(0);
    expect(await countAdminRows(row.id)).toBe(0);
  });

  it("RISK-5: same user + same day booked twice keeps ONE confirm row (stable id)", async () => {
    const first = await withTransaction((c) =>
      insertAppointmentWithConfirms(c, sampleRow(), [ADMIN_A]),
    );
    // Rebook: new request row (new candidate id + fields) but same user + same VN day.
    const second = await withTransaction((c) =>
      insertAppointmentWithConfirms(c, sampleRow({ name: "Rebooked Name" }), [ADMIN_A]),
    );

    // The upsert's DO UPDATE keeps the original row id → every dedup_key is stable.
    expect(second.id).toBe(first.id);
    expect(await countOutbox(`appointment:${first.id}:confirm:${SLOT_DEFAULT}`)).toBe(1);
    expect(await countOutbox(`admin_notify:${first.id}:${ADMIN_A}:0:${SLOT_DEFAULT}`)).toBe(1);
    expect(await countAdminRows(first.id)).toBe(1);
    expect(await countAppointments()).toBe(1);
  });

  it("Bug #3: same-day rebook to a NEW time re-notifies — fresh confirm + admin rows on the new slot", async () => {
    const NEW_TIME = new Date("2026-08-01T15:00:00+07:00"); // same VN day, different clock time
    const SLOT_NEW = NEW_TIME.getTime();

    const first = await withTransaction((c) =>
      insertAppointmentWithConfirms(c, sampleRow(), [ADMIN_A]),
    );
    // Rebook the same user + same VN day to a DIFFERENT time — upsert keeps the row id.
    const second = await withTransaction((c) =>
      insertAppointmentWithConfirms(c, sampleRow({ scheduled_at: NEW_TIME, name: "Rebooked Later" }), [ADMIN_A]),
    );
    expect(second.id).toBe(first.id);
    expect(await countAppointments()).toBe(1);

    // Original-slot rows are LEFT AS-IS (stale by design — the rebook adds, never retracts)…
    expect(await countOutbox(`appointment:${first.id}:confirm:${SLOT_DEFAULT}`)).toBe(1);
    expect(await countOutbox(`admin_notify:${first.id}:${ADMIN_A}:0:${SLOT_DEFAULT}`)).toBe(1);
    // …and a NEW corrected-time row is enqueued for BOTH patient confirm and admin notice.
    expect(await countOutbox(`appointment:${first.id}:confirm:${SLOT_NEW}`)).toBe(1);
    expect(await countOutbox(`admin_notify:${first.id}:${ADMIN_A}:0:${SLOT_NEW}`)).toBe(1);
    // Two admin rows total for this appointment — one per distinct booked slot.
    expect(await countAdminRows(first.id)).toBe(2);

    // The new confirm row actually carries the corrected booking_time (15:00 VN), not the old.
    const confirm = await query<{ booking_time: string }>(
      `SELECT payload->'params'->>'booking_time' AS booking_time
         FROM outbox_messages WHERE dedup_key = $1`,
      [`appointment:${first.id}:confirm:${SLOT_NEW}`],
    );
    expect(confirm.rows[0]!.booking_time).toBe("15:00");
  });

  it("RISK-6: two active admins, single-chunk → two rows, idempotent on re-enqueue", async () => {
    const saved = await withTransaction((c) =>
      insertAppointmentWithConfirms(c, sampleRow(), [ADMIN_A, ADMIN_B]),
    );
    expect(await countOutbox(`admin_notify:${saved.id}:${ADMIN_A}:0:${SLOT_DEFAULT}`)).toBe(1);
    expect(await countOutbox(`admin_notify:${saved.id}:${ADMIN_B}:0:${SLOT_DEFAULT}`)).toBe(1);
    expect(await countAdminRows(saved.id)).toBe(2);

    // Re-enqueue with the SAME persisted id → ON CONFLICT (dedup_key) no-op, still 2.
    await withTransaction((c) =>
      enqueueBookingConfirms(
        c,
        saved,
        {
          customer_name:   "Nguyen Van Test",
          phone:           "0900000000",
          scheduled_at:    new Date("2026-08-01T09:30:00+07:00"),
          symptoms:        "đau lưng",
          additional_help: null,
        },
        [ADMIN_A, ADMIN_B],
      ),
    );
    expect(await countAdminRows(saved.id)).toBe(2);
  });

  it("RISK-6: a multi-chunk admin notice fans out to one row per (uid, chunk)", async () => {
    // Symptoms long enough that formatScheduleMessages splits into ≥2 chunks
    // (the Bệnh line alone exceeds the ~1800-char pack limit).
    const bigSymptoms = "x".repeat(1800);
    const saved = await withTransaction((c) =>
      insertAppointmentWithConfirms(c, sampleRow({ symptoms: bigSymptoms }), [ADMIN_A, ADMIN_B]),
    );

    // 2 uids × 2 chunks = 4 admin rows, keyed :{uid}:0 and :{uid}:1.
    expect(await countOutbox(`admin_notify:${saved.id}:${ADMIN_A}:0:${SLOT_DEFAULT}`)).toBe(1);
    expect(await countOutbox(`admin_notify:${saved.id}:${ADMIN_A}:1:${SLOT_DEFAULT}`)).toBe(1);
    expect(await countOutbox(`admin_notify:${saved.id}:${ADMIN_B}:0:${SLOT_DEFAULT}`)).toBe(1);
    expect(await countOutbox(`admin_notify:${saved.id}:${ADMIN_B}:1:${SLOT_DEFAULT}`)).toBe(1);
    expect(await countAdminRows(saved.id)).toBe(4);
  });

  it("a phoneless booking inserts the appointment but enqueues NO confirm and NO admin rows", async () => {
    const saved = await withTransaction((c) =>
      insertAppointmentWithConfirms(c, sampleRow({ phone: null }), [ADMIN_A, ADMIN_B]),
    );

    // Appointment still persisted + 201-worthy, but nothing to ZBS/OA-send.
    expect(await countAppointments()).toBe(1);
    expect(await countOutbox(`appointment:${saved.id}:confirm:${SLOT_DEFAULT}`)).toBe(0);
    expect(await countAdminRows(saved.id)).toBe(0);
  });
});
