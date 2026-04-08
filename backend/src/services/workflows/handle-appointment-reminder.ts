/**
 * handle-appointment-reminder.ts — Fires an appointment_reminder event.
 *
 * Fetches fresh prescription metadata from vietmis_prescriptions,
 * sends the reminder via Zalo, then creates the post_checkup event
 * scheduled for next_exam_date + 3 days at the prescription's created_at time-of-day.
 */

import { query }                          from "../../db/client";
import { logger }                         from "../../shared/logger";
import {
  markEventRunning,
  markEventDone,
  markEventFailed,
  createWorkflowEvent,
}                                         from "../../shared/db/workflows";
import type { WorkflowEventWithPatient }  from "../../shared/db/workflows";
import { parseEventPayload }              from "./event-schemas";
import {
  formatAppointmentReminder,
  buildFollowupTemplateParams,
}                                         from "./message-formatters";
import { defaultZaloSend, type ZaloSendFn } from "./zalo-delivery";

const SVC = "workflow:appointment-reminder";

export async function handleAppointmentReminder(
  event:    WorkflowEventWithPatient,
  zaloSend: ZaloSendFn = defaultZaloSend,
): Promise<void> {
  await markEventRunning(event.id);

  try {
    const payload = parseEventPayload("appointment_reminder", event.payload);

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
             WHEN NULLIF(created_date_raw, '') ~ '^\\d{2}/\\d{2}/\\d{4}\\s+\\d{2}:\\d{2}$'
             THEN to_timestamp(NULLIF(created_date_raw, ''), 'DD/MM/YYYY HH24:MI')
             WHEN NULLIF(created_date_raw, '') ~ '^\\d{2}/\\d{2}/\\d{4}$'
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
    const prescCreatedAt = prescRes.rows[0]?.effective_created_at ?? null;
    const doctorName = prescRes.rows[0]?.doctor_name ?? null;
    const nextExamDate = dbDate ?? (payload.next_exam_date_iso ? new Date(payload.next_exam_date_iso) : null);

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
    const msgId = await zaloSend(
      event.client_zalo_contact_id,
      event.client_phone_normalized,
      text,
      "reminder",
      templateParams,
    );

    if (msgId === null) {
      logger.warn(SVC, `${event.id} skipped: no contact info for patient_id=${event.patient_id}`);
      await markEventFailed(event.id, "no zalo contact or phone");
      return;
    }

    await markEventDone(event.id);
    logger.info(SVC, `${event.id} done — reminder sent`, { msgId });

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
    await markEventFailed(event.id, error);
    logger.error(SVC, `${event.id} failed: ${error}`);
  }
}
