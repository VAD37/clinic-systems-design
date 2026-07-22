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
import { config } from "../config";
import { routeRecipient } from "../notify-route";
import { logger } from "../logger";
import type { Queryable } from "../../db/client";
import type { MiniAppAppointmentInsert } from "../schema";

const SVC = "booking";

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
  // No phone → we can neither ZBS-send the patient confirm (channel 'zbs' needs a
  // phone) nor give admins a callback number. Skip BOTH enqueues: an empty-recipient
  // row would be a guaranteed send failure and dead-letter noise. The appointment row
  // is already persisted by the caller and the 201 still succeeds. Same net outcome as
  // the old post-201 silent-catch path, minus the dead-letter alert.
  const phoneStripped = details.phone?.replace(/\s+/g, "") ?? "";
  if (phoneStripped === "") {
    logger.info(SVC, "Booking has no phone — skipping schedule-confirm + admin-notify enqueues", {
      appointment_id:  saved.id,
      confirmation_id: saved.confirmation_id,
    });
    return;
  }

  // ── Patient scheduleConfirm (channel 'zbs' — softZaloIdentify gives no OA uid) ──
  // Debug-only recipient reroute (inert in release: config.debug.* are null, so
  // routeRecipient passes the real { phone, zaloId:null } through unchanged and the
  // channel stays 'zbs'). Swaps only the DESTINATION — the dedup_key stays keyed on
  // the persisted saved.id, never on `routed.*`, so idempotency is unaffected.
  const routedPatient = routeRecipient(
    { phone: details.phone, zaloId: null },
    { zaloId: config.debug.notifyOverrideZaloId, phone: config.debug.notifyOverridePhone },
  );
  const patientDest = { phone: routedPatient.phone ?? null, zaloId: routedPatient.zaloId ?? null };
  const patientPayload = buildTemplatePayload(
    patientDest,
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
      channel:       patientDest.zaloId ? "oa" : "zbs",
      templateId:    patientPayload.templateId,
      payload:       patientPayload,
    },
    exec,
  );

  // ── Admin fan-out — ONE outbox row per (uid, chunk) ──────────────────────────
  // formatScheduleMessages packs the notice into ≤1800-char chunks; the old inline
  // path sent EACH chunk as a separate sendText. Mirror that here — joining the
  // chunks into one oa_text could exceed Zalo OA's ~2000-char single-message limit
  // and dead-letter the whole notification. dedup_key = admin_notify:{id}:{uid}:{i}
  // is stable per (uid, chunk), so a re-enqueue (rebook / reconciler) is a no-op.
  const notice: AdminScheduleNotice = {
    customer_name:   details.customer_name,
    phone:           details.phone,
    scheduled_at:    details.scheduled_at,
    symptoms:        details.symptoms,
    additional_help: details.additional_help,
    confirmation_id: saved.confirmation_id,
  };
  const chunks = formatScheduleMessages(notice);

  for (const uid of adminUids) {
    // ── Debug-only recipient reroute (A2) ───────────────────────────────────────
    // A debug/dev stack must NEVER contact the real clinic admin: worker.ts decideGate
    // deliberately does NOT gate admin_notify (it sends regardless of
    // notifications_enabled), so rerouting the DESTINATION is the only safe control. In
    // a debug build every admin destination collapses to the override, so a cloned-prod
    // booking's real patient PII can never reach the real doctor's Zalo. Inert in
    // release: config.debug.* are null, routeRecipient passes the real admin uid through
    // unchanged and the channel stays 'oa'. Swaps ONLY the destination — the dedup_key
    // below stays keyed on the ORIGINAL admin uid + chunk index (never on the routed
    // destination), so idempotency is unaffected even when N admins all reroute to one
    // override (each row keeps its own original-uid key → no collision).
    const routedAdmin = routeRecipient(
      { zaloId: uid },
      { zaloId: config.debug.notifyOverrideZaloId, phone: config.debug.notifyOverridePhone },
    );
    const adminDest = { phone: routedAdmin.phone ?? null, zaloId: routedAdmin.zaloId ?? null };
    const channel = adminDest.zaloId ? "oa" : "zbs";

    // The admin notice is an OA free-text message (oa_text requires an OA uid). A debug
    // override that sets ONLY a phone (no zaloId) leaves no valid OA target once
    // routeRecipient has REPLACED the real admin uid — so there is nothing safe to send.
    // Skip rather than enqueue a guaranteed-dead row OR fall back to the real admin.
    // Never fires in release (adminDest.zaloId === uid) or under a zaloId override.
    if (!adminDest.zaloId) {
      logger.warn(SVC, "Debug override has no zaloId — skipping admin_notify (oa_text needs an OA uid)", {
        appointment_id: saved.id,
        original_uid:   uid,
      });
      continue;
    }

    for (let i = 0; i < chunks.length; i++) {
      await enqueueOutbox(
        {
          dedupKey:      buildDedupKey("admin_notify", saved.id, `${uid}:${i}`),
          aggregateType: "admin_notify",
          aggregateId:   saved.id,
          channel,
          templateId:    null,
          payload:       buildOaTextPayload(adminDest.zaloId, chunks[i]!),
        },
        exec,
      );
    }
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
