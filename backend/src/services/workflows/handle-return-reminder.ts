/**
 * handle-return-reminder.ts — Fires a return_reminder event.
 *
 * Sent 1 day before a patient's scheduled return visit (tái khám).
 * Uses the post-checkup care template (563759) — correct for post-prescription
 * patients, NOT the appointment-booking reminder (550633) which is for mini-app bookings.
 *
 * After sending, creates the post_checkup event scheduled for next_exam_date + 3 days.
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
import {
  formatAppointmentReminder,
  buildFollowupTemplateParams,
}                                         from "./message-formatters";
import { defaultZaloSend, type ZaloSendFn } from "./zalo-delivery";
import { recordSendFailure }               from "./send-failure";

const SVC = "workflow:return-reminder";

export async function handleReturnReminder(
  event:    WorkflowEventWithPatient,
  zaloSend: ZaloSendFn = defaultZaloSend,
): Promise<void> {
  await markEventRunning(event.id);

  // Outputs of the send phase, consumed by post-send scheduling below.
  let nextExamDate:   Date | null = null;
  let prescCreatedAt: Date | null = null;
  let sendSucceeded = false;

  try {
    if (!(await isNotificationsEnabled())) {
      logger.info(SVC, `${event.id} skipped: notifications_enabled is off`);
      await markEventSkipped(event.id);
      return;
    }

    const payload = parseEventPayload("return_reminder", event.payload);

    // Fetch fresh fields from DB — prescription may have been updated since event creation.
    const prescRes = await query<{
      next_exam_date_at: Date | null;
      effective_created_at: Date | null;
      doctor_name: string | null;
    }>(
      `SELECT
         next_exam_date_at,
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
    const dbDate = prescRes.rows[0]?.next_exam_date_at ?? null;
    prescCreatedAt = prescRes.rows[0]?.effective_created_at ?? null;
    const doctorName = prescRes.rows[0]?.doctor_name ?? null;
    nextExamDate = dbDate ?? (payload.next_exam_date_iso ? new Date(payload.next_exam_date_iso) : null);

    if (!nextExamDate) {
      await markEventFailed(event.id, "missing next_exam_date");
      logger.warn(SVC, `${event.id} failed: no exam date for ${event.prescription_code}`);
      return;
    }

    const text  = formatAppointmentReminder(event.client_full_name, nextExamDate);
    const templateParams = buildFollowupTemplateParams(
      event.client_full_name,
      event.prescription_code,
      doctorName,
      nextExamDate,
      prescCreatedAt,
    );
    // Use postCheckup template (563759 — "Chăm Sóc & Thăm Hỏi Sức Khỏe") for post-prescription
    // return reminders. appointmentReminder (550633) is reserved for mini-app booking reminders.
    const msgId = await zaloSend(
      event.client_zalo_contact_id,
      event.client_phone_normalized,
      text,
      "postCheckup",
      templateParams,
    );

    if (msgId === null) {
      logger.warn(SVC, `${event.id} skipped: no contact info for patient_id=${event.patient_id}`);
      await markEventFailed(event.id, "no zalo contact or phone");
      return;
    }

    await markEventDone(event.id);
    sendSucceeded = true;
    logger.info(SVC, `${event.id} done — return reminder sent`, { msgId });
  } catch (err) {
    // Transient failures retry (reset to 'pending'); permanent ones stay 'failed'.
    await recordSendFailure(event, err);
    return;
  }

  // ── Post-send: schedule post_checkup ──────────────────────────────────────
  // Isolated from the send try/catch (F4): once the reminder is delivered and
  // the event is marked 'done', a downstream scheduling failure must NEVER flip
  // the event back to 'failed' — re-driving on the next drain would duplicate-send.
  if (!sendSucceeded || !nextExamDate) return;

  try {
    // Schedule post_checkup: next_exam_date + 3 days.
    // Keep created_at clock time so sends are distributed across the day.
    const postCheckupAt = new Date(nextExamDate.getTime() + 3 * 86400_000);
    if (prescCreatedAt !== null) {
      postCheckupAt.setUTCHours(
        prescCreatedAt.getUTCHours(),
        prescCreatedAt.getUTCMinutes(),
        prescCreatedAt.getUTCSeconds(),
        prescCreatedAt.getUTCMilliseconds(),
      );
    }
    await createWorkflowEvent({
      workflowId:       event.workflow_id,
      prescriptionCode: event.prescription_code,
      eventType:        "post_checkup",
      payload:          {},
      scheduledAt:      postCheckupAt,
    });

    logger.info(SVC, `${event.id} post_checkup scheduled`, {
      scheduledAt: postCheckupAt.toISOString(),
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.error(SVC, `${event.id} post_checkup scheduling failed (event remains 'done'): ${error}`);
  }
}
