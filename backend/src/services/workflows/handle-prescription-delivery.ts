/**
 * handle-prescription-delivery.ts — Fires a prescription_delivery event.
 *
 * Sends a brief Zalo notification (prescription code, patient name, phone) immediately
 * when a new prescription is detected. No Vietmis re-sync or medicine list — the cron
 * job fires right away and the message is always current at detection time.
 *
 * If next_exam_date is set: sends the template, then schedules the return_reminder for
 * next_exam_date - 1 day.
 * If next_exam_date is null (nurse forgot to enter one): the ZBS template's `next_date`
 * field is type 11 (DATE) and rejects non-date strings with -1124, so we substitute a
 * +7-day fallback so the prescription notification still goes out. No return_reminder
 * (and therefore no post_checkup) is scheduled — the fallback date is fake.
 *
 * Gated by the single `notifications_enabled` settings row — when off, the event is
 * marked skipped (not failed) and no Zalo message goes out.
 */

import { query }                          from "../../db/client";
import { logger }                         from "../../shared/logger";
import {
  markEventRunning,
  markEventDone,
  markEventFailed,
  markEventSkipped,
  createWorkflowEvent,
}                                         from "../../shared/db/workflows";
import type { WorkflowEventWithPatient }  from "../../shared/db/workflows";
import { isNotificationsEnabled }         from "../../shared/db/notifications";
import { parseEventPayload }              from "./event-schemas";
import { defaultZaloSend, type ZaloSendFn } from "./zalo-delivery";
import { formatVnDate }                    from "./message-formatters";
import { recordSendFailure }               from "./send-failure";

const SVC = "workflow:prescription-delivery";

/**
 * Prescriptions imported more than 24 hours ago are considered stale.
 * This happens when a server is restarted after a long downtime and processes a
 * backlog of old imports. Sending stale notifications would confuse patients.
 * The event is marked skipped (not failed) — the import cycle is recorded,
 * but no Zalo message is sent and no appointment_reminder is created.
 */
const STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

// ZBS `next_date` is type 11 (DATE); non-date strings return Zalo -1124.
// When the nurse didn't pick a return date, default to +7 days so the message
// still goes out — but skip downstream events (the fallback is fake).
const FALLBACK_DAYS = 7;

export async function handlePrescriptionDelivery(
  event:    WorkflowEventWithPatient,
  zaloSend: ZaloSendFn = defaultZaloSend,
): Promise<void> {
  await markEventRunning(event.id);

  // Outputs of the send phase, consumed by the post-send scheduling phase below.
  let nextExamDate:   Date | null = null;
  let prescCreatedAt: Date | null = null;
  let payloadIso:     string | null = null;
  let sendSucceeded = false;

  try {
    if (!(await isNotificationsEnabled())) {
      logger.info(SVC, `${event.id} skipped: notifications_enabled is off`);
      await markEventSkipped(event.id);
      return;
    }

    const payload = parseEventPayload("prescription_delivery", event.payload);
    payloadIso = payload.next_exam_date_iso;

    // ── Age + doctor check ────────────────────────────────────────────────────
    const infoRes = await query<{
      effective_created_at: Date | null;
      doctor_name:          string | null;
    }>(
      `SELECT
         COALESCE(
           created_at,
           CASE
             WHEN NULLIF(created_date_raw, '') ~ '^\\d{1,2}/\\d{1,2}/\\d{4}\\s+\\d{2}:\\d{2}$'
             THEN to_timestamp(NULLIF(created_date_raw, ''), 'DD/MM/YYYY HH24:MI')
             WHEN NULLIF(created_date_raw, '') ~ '^\\d{1,2}/\\d{1,2}/\\d{4}$'
             THEN to_timestamp(NULLIF(created_date_raw, ''), 'DD/MM/YYYY')
             ELSE NULL
           END
         ) AS effective_created_at,
         doctor_name
       FROM vietmis_prescriptions
      WHERE prescription_code = $1`,
      [event.prescription_code],
    );

    // ── Stale guard: skip if prescription was created more than 24h ago ───────
    prescCreatedAt = infoRes.rows[0]?.effective_created_at ?? null;
    if (prescCreatedAt !== null && Date.now() - prescCreatedAt.getTime() > STALE_THRESHOLD_MS) {
      const ageHours = Math.floor((Date.now() - prescCreatedAt.getTime()) / 3_600_000);
      logger.info(
        SVC,
        `${event.id} skipped: prescription ${event.prescription_code} is ${ageHours}h old (stale threshold 24h)`,
        { prescriptionCode: event.prescription_code, ageHours },
      );
      await markEventSkipped(event.id);
      return;
    }

    const doctorName = infoRes.rows[0]?.doctor_name ?? "";
    nextExamDate = payload.next_exam_date_iso ? new Date(payload.next_exam_date_iso) : null;

    // ── Send ZBS notification (template 563442 — examConfirm) ────────────────
    const templateNextDate = nextExamDate
      ?? new Date(Date.now() + FALLBACK_DAYS * 86400_000);

    const msgId = await zaloSend(
      null,
      event.client_phone_normalized,
      event.prescription_code,
      "examConfirm",
      {
        customer_name: event.client_full_name ?? "Bệnh nhân",
        id:            event.prescription_code,
        doctor_name:   doctorName || "Bác sĩ phòng khám",
        next_date:     formatVnDate(templateNextDate),
      },
    );

    if (msgId === null) {
      logger.warn(SVC, `${event.id} skipped: no phone or template not registered for patient_id=${event.patient_id}`);
      await markEventFailed(event.id, "no phone or template not registered");
      return;
    }

    await markEventDone(event.id);
    sendSucceeded = true;
    logger.info(SVC, `${event.id} done — prescription notification sent`, { msgId });
  } catch (err) {
    // Transient failures (missing/unwritten token file, network, retryable Zalo
    // errors) are reset to 'pending' and re-driven on the next tick instead of
    // terminally failing — see recordSendFailure. -137/-1124/etc. stay terminal.
    await recordSendFailure(event, err);
    return;
  }

  // ── Post-send: schedule return_reminder ──────────────────────────────────
  // Isolated from the send try/catch (F4): once the message is delivered and
  // the event is marked 'done', a downstream scheduling failure must NEVER flip
  // the event back to 'failed' — that re-drives the row on the next drain tick
  // and the patient gets a duplicate prescription notification.
  if (!sendSucceeded) return;

  try {
    if (!nextExamDate) {
      logger.warn(SVC, `${event.id} no next_exam_date — sent with +${FALLBACK_DAYS}d fallback; return_reminder + post_checkup skipped`);
      return;
    }

    // Schedule return_reminder: next_exam_date - 24h.
    // Keep each prescription's original created_at time to avoid burst sends.
    const reminderDate = new Date(nextExamDate.getTime() - 86400_000);
    if (prescCreatedAt !== null) {
      reminderDate.setUTCHours(
        prescCreatedAt.getUTCHours(),
        prescCreatedAt.getUTCMinutes(),
        prescCreatedAt.getUTCSeconds(),
        prescCreatedAt.getUTCMilliseconds(),
      );
    }

    await createWorkflowEvent({
      workflowId:       event.workflow_id,
      prescriptionCode: event.prescription_code,
      eventType:        "return_reminder",
      payload:          { next_exam_date_iso: payloadIso },
      scheduledAt:      reminderDate,
    });

    logger.info(SVC, `${event.id} return_reminder scheduled`, {
      scheduledAt: reminderDate.toISOString(),
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.error(SVC, `${event.id} return_reminder scheduling failed (event remains 'done'): ${error}`);
  }
}
