/**
 * shared/db/booking.ts — the mini-app booking producer (System 4).
 *
 * A booking has three durable effects that MUST land atomically (Invariant 7):
 *   1. the miniapp_appointments row (upsert — same user + same day is a rebook),
 *   2. a patient scheduleConfirm template outbox row,
 *   3. one admin_notify oa_text outbox row per active admin uid.
 *
 * All three run on ONE transaction client passed in by the caller (`exec`), so a
 * failure rolls back the appointment AND its queued notifications together — no
 * more post-201 fire-and-forget sends that can be lost on crash. The F2 delivery
 * worker drains the outbox and performs the actual Zalo send with
 * retry/backoff/dead-letter; this module only shapes the durable intent.
 *
 * Idempotency (DB-as-source-of-truth checklist item 2): every dedup_key is built
 * from the PERSISTED appointment id returned by the upsert (`type:id:stage`), never
 * a per-request UUID. On a same-day rebook the upsert's DO UPDATE keeps the original
 * row id, so the dedup_key is stable and enqueueOutbox's ON CONFLICT (dedup_key) DO
 * NOTHING makes the second booking a no-op for the outbox.
 */

import { buildDedupKey, enqueueOutbox } from "./outbox";
import { buildTemplatePayload, buildOaTextPayload } from "../zalo/outbox-envelope";
import { activeAdmins, formatScheduleMessages } from "../zalo/admin-notify";
import type { AdminScheduleNotice } from "../zalo/admin-notify";
import type { Queryable } from "../../db/client";
import type { MiniAppAppointmentInsert } from "../schema";

/** The id + confirmation_id the upsert returns — the persisted identity a rebook preserves. */
export interface SavedAppointment {
  id:              string;
  confirmation_id: number;
}

/** The booking fields the outbox rows need — a subset of the appointment row. */
export interface BookingDetails {
  customer_name:   string;
  phone:           string | null;
  scheduled_at:    Date;
  symptoms:        string;
  additional_help: string | null;
}

/**
 * CTE upsert: compute the next per-date confirmation_id, INSERT the appointment,
 * and on same-day rebook (unique on zalo_user_id + VN date) UPDATE every field but
 * keep the original id + confirmation_id. RETURNING gives the persisted identity.
 * Byte-for-byte the SQL that previously lived inline in index-api.ts.
 */
const UPSERT_APPOINTMENT_SQL = `WITH next_id AS (
    SELECT COALESCE(MAX(confirmation_id), 0) + 1 AS cid
    FROM miniapp_appointments
    WHERE (scheduled_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
        = ($8 AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
  )
  INSERT INTO miniapp_appointments
    (id, zalo_user_id, zalo_name, name, phone, address,
     symptoms, scheduled_at, additional_help, confirmation_id)
  SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9, next_id.cid
  FROM next_id
  ON CONFLICT (zalo_user_id, ((scheduled_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date))
  DO UPDATE SET
    zalo_name       = EXCLUDED.zalo_name,
    name            = EXCLUDED.name,
    phone           = EXCLUDED.phone,
    address         = EXCLUDED.address,
    symptoms        = EXCLUDED.symptoms,
    scheduled_at    = EXCLUDED.scheduled_at,
    additional_help = EXCLUDED.additional_help
  RETURNING id, confirmation_id`;

/** Active admin OA uids that should receive new-schedule notifications. */
export function activeAdminUids(): readonly string[] {
  return activeAdmins().map((a) => a.uid);
}

/** Format a Date as DD/MM/YYYY in Vietnam time (UTC+7, no DST). Matches templates.ts. */
function formatVnDate(d: Date): string {
  const vn = new Date(d.getTime() + 7 * 3600_000);
  const dd = String(vn.getUTCDate()).padStart(2, "0");
  const mm = String(vn.getUTCMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${vn.getUTCFullYear()}`;
}

/** Format a Date as HH:MM in Vietnam time (UTC+7, no DST). */
function formatVnTime(d: Date): string {
  const vn  = new Date(d.getTime() + 7 * 3600_000);
  const hh  = String(vn.getUTCHours()).padStart(2, "0");
  const min = String(vn.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${min}`;
}

/**
 * Enqueue the booking-confirm outbox rows on the caller's transaction client:
 *   - the patient scheduleConfirm template row (channel 'zbs' — softZaloIdentify
 *     never yields a real OA uid, so recipient.zaloId is null and the worker takes
 *     the ZBS phone path),
 *   - one admin_notify oa_text row per active admin uid (channel 'oa').
 *
 * Every enqueue keys on the persisted `saved.id`, so a re-run (rebook, reconciler)
 * is a no-op via ON CONFLICT (dedup_key). Preserves today's "no phone → skip admin
 * notify" behaviour (admins can't call back an unactionable booking).
 */
export async function enqueueBookingConfirms(
  exec:      Queryable,
  saved:     SavedAppointment,
  details:   BookingDetails,
  adminUids: readonly string[],
): Promise<void> {
  const patientPayload = buildTemplatePayload(
    { phone: details.phone, zaloId: null },
    "scheduleConfirm",
    {
      customer_name:   details.customer_name,
      booking_date:    formatVnDate(details.scheduled_at),
      booking_time:    formatVnTime(details.scheduled_at),
      confirmation_id: String(saved.confirmation_id),
    },
  );
  await enqueueOutbox(
    {
      dedupKey:      buildDedupKey("appointment", saved.id, "confirm"),
      aggregateType: "appointment",
      aggregateId:   saved.id,
      channel:       "zbs",
      templateId:    patientPayload.templateId,
      payload:       patientPayload,
    },
    exec,
  );

  const phoneStripped = details.phone?.replace(/\s+/g, "") ?? "";
  if (phoneStripped === "") return;

  const notice: AdminScheduleNotice = {
    customer_name:   details.customer_name,
    phone:           details.phone,
    scheduled_at:    details.scheduled_at,
    symptoms:        details.symptoms,
    additional_help: details.additional_help,
    confirmation_id: saved.confirmation_id,
  };
  // The old inline path packed the notice into ≤1800-char chunks and sent each as a
  // separate sendText. One outbox row carries one oa_text, so join the parts back
  // into a single durable message — the wording (header / Bệnh / note) is identical.
  const adminText = formatScheduleMessages(notice).join("\n");

  for (const uid of adminUids) {
    await enqueueOutbox(
      {
        dedupKey:      buildDedupKey("admin_notify", saved.id, uid),
        aggregateType: "admin_notify",
        aggregateId:   saved.id,
        channel:       "oa",
        templateId:    null,
        payload:       buildOaTextPayload(uid, adminText),
      },
      exec,
    );
  }
}

/**
 * Upsert a mini-app appointment AND enqueue its booking-confirm outbox rows on ONE
 * transaction client. The caller MUST pass a client bound to an open transaction
 * (BEGIN already issued) so the appointment row and outbox rows commit or roll back
 * together (Invariant 7). Returns the persisted id + confirmation_id.
 */
export async function insertAppointmentWithConfirms(
  exec:      Queryable,
  row:       MiniAppAppointmentInsert,
  adminUids: readonly string[] = activeAdminUids(),
): Promise<SavedAppointment> {
  const result = await exec.query<SavedAppointment>(UPSERT_APPOINTMENT_SQL, [
    row.id, row.zalo_user_id, row.zalo_name, row.name,
    row.phone, row.address, row.symptoms,
    row.scheduled_at, row.additional_help,
  ]);
  const saved = result.rows[0]!;
  await enqueueBookingConfirms(
    exec,
    saved,
    {
      customer_name:   row.name,
      phone:           row.phone,
      scheduled_at:    row.scheduled_at,
      symptoms:        row.symptoms,
      additional_help: row.additional_help,
    },
    adminUids,
  );
  return saved;
}
