/**
 * handle-post-checkup.ts — Fires a post_checkup event.
 *
 * Gated by the single `notifications_enabled` settings row — when off, the event
 * is marked skipped (cycle still recorded, no message sent).
 *
 * This is the final event in a prescription cycle — no next event is created.
 */

import { logger }                         from "../../shared/logger";
import {
  markEventRunning,
  markEventDone,
  markEventFailed,
  markEventSkipped,
}                                         from "../../shared/db/workflows";
import { query }                          from "../../db/client";
import type { WorkflowEventWithPatient }  from "../../shared/db/workflows";
import { isNotificationsEnabled }         from "../../shared/db/notifications";
import {
  formatPostCheckup,
  buildFollowupTemplateParams,
}                                         from "./message-formatters";
import { defaultZaloSend, type ZaloSendFn } from "./zalo-delivery";
import { recordSendFailure }               from "./send-failure";

const SVC = "workflow:post-checkup";

export async function handlePostCheckup(
  event:   WorkflowEventWithPatient,
  opts: { zaloSend?: ZaloSendFn } = {},
): Promise<void> {
  const zaloSend = opts.zaloSend ?? defaultZaloSend;

  await markEventRunning(event.id);

  if (!(await isNotificationsEnabled())) {
    await markEventSkipped(event.id);
    logger.info(SVC, `${event.id} skipped — notifications_enabled is off`);
    return;
  }

  try {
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
    const nextExamDate = prescRes.rows[0]?.next_exam_date_at ?? null;
    const prescCreatedAt = prescRes.rows[0]?.effective_created_at ?? null;
    const doctorName = prescRes.rows[0]?.doctor_name ?? null;

    const text  = formatPostCheckup(event.client_full_name);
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
      "postCheckup",
      templateParams,
    );

    if (msgId === null) {
      logger.warn(SVC, `${event.id} skipped: no contact info for patient_id=${event.patient_id}`);
      await markEventFailed(event.id, "no zalo contact or phone");
      return;
    }

    await markEventDone(event.id);
    logger.info(SVC, `${event.id} done — post-checkup sent, cycle complete`, { msgId });
  } catch (err) {
    // Transient failures retry (reset to 'pending'); permanent ones stay 'failed'.
    await recordSendFailure(event, err);
  }
}
