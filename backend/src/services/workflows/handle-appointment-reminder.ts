/**
 * handle-appointment-reminder.ts — Fires an appointment_reminder event.
 *
 * Fetches fresh next_exam_date from vietmis_prescriptions (may have been updated),
 * sends the reminder via Zalo, then creates the post_checkup event
 * scheduled for next_exam_date + 3 days.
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
import { formatAppointmentReminder }      from "./message-formatters";
import { defaultZaloSend, type ZaloSendFn } from "./zalo-delivery";

const SVC = "workflow:appointment-reminder";

export async function handleAppointmentReminder(
  event:    WorkflowEventWithPatient,
  zaloSend: ZaloSendFn = defaultZaloSend,
): Promise<void> {
  await markEventRunning(event.id);

  try {
    const payload = parseEventPayload("appointment_reminder", event.payload);

    // Fetch fresh next_exam_date from DB — prescription may have been updated since event was created
    const prescRes = await query<{ next_exam_date_unix: number | null }>(
      "SELECT next_exam_date AS next_exam_date_unix FROM vietmis_prescriptions WHERE prescription_code = $1",
      [event.prescription_code],
    );
    // pg returns BIGINT columns as strings — coerce to number before arithmetic
    const rawDate = prescRes.rows[0]?.next_exam_date_unix ?? null;
    const nextExamUnix = rawDate !== null ? Number(rawDate) : payload.next_exam_date_unix;

    if (!nextExamUnix) {
      await markEventFailed(event.id, "missing next_exam_date_unix");
      logger.warn(SVC, `${event.id} failed: no exam date for ${event.prescription_code}`);
      return;
    }

    const text  = formatAppointmentReminder(event.client_full_name, nextExamUnix);
    const msgId = await zaloSend(
      event.client_zalo_contact_id,
      event.client_phone_normalized,
      text,
    );

    if (msgId === null) {
      logger.warn(SVC, `${event.id} skipped: no contact info for patient_id=${event.patient_id}`);
      await markEventFailed(event.id, "no zalo contact or phone");
      return;
    }

    await markEventDone(event.id);
    logger.info(SVC, `${event.id} done — reminder sent`, { msgId });

    // Schedule post_checkup: next_exam_date + 3 days
    const postCheckupAt = new Date((nextExamUnix + 3 * 86400) * 1000);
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
