/**
 * handle-return-reminder.ts — Fires a return_reminder event.
 *
 * Sent 1 day before a patient's scheduled return visit (tái khám).
 * Uses the post-checkup care template (611468) — correct for post-prescription
 * patients, NOT the appointment-booking reminder (550633) which is for mini-app bookings.
 *
 * The handler durably captures the intent to notify: it marks the event 'done' and
 * enqueues an outbox_messages row IN THE SAME TRANSACTION (Invariant 7); the F2
 * worker performs the actual send. No inline send, no event-level retry stack
 * (Invariant 1). After the enqueue commits, it creates the post_checkup event
 * scheduled for next_exam_date + 3 days.
 */

import { query, withTransaction }         from "../../db/client";
import { config }                          from "../../shared/config";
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
import { enqueueOutbox, buildDedupKey }   from "../../shared/db/outbox";
import { buildTemplatePayload }           from "../../shared/zalo/outbox-envelope";
import { parseEventPayload }              from "./event-schemas";
import { buildFollowupTemplateParams }    from "./message-formatters";
import type { ZaloSendFn }                from "./zalo-delivery";

const SVC = "workflow:return-reminder";

export async function handleReturnReminder(
  event:      WorkflowEventWithPatient,
  // Retained only so existing callers (run-workflow) keep their call signature.
  // The delivery seam moved to the outbox — this handler no longer sends inline.
  _zaloSend?: ZaloSendFn,
): Promise<void> {
  await markEventRunning(event.id);

  // Outputs of the enqueue phase, consumed by post-commit scheduling below.
  let nextExamDate:   Date | null = null;
  let prescCreatedAt: Date | null = null;
  let enqueued = false;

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

    // ── Recipient — no phone AND no zaloId: no-fault SKIP, not a fail. The patient
    //    just has no contact on file — nobody's fault. Marking it 'skipped' (not
    //    'failed') keeps it out of the zalo-delivery fail-rate alert, stops the
    //    reconciler from re-driving it forever (still no phone next time), and logs
    //    at INFO instead of WARN (no ops_log severity noise). ──────────────────────
    const recipient = {
      phone:  event.client_phone_normalized,
      zaloId: event.client_zalo_contact_id,
    };
    if (!recipient.phone && !recipient.zaloId) {
      logger.info(SVC, `${event.id} skipped: no recipient (phone/zaloId) on file for patient_id=${event.patient_id}`);
      await markEventSkipped(event.id, "no recipient (phone/zaloId)");
      return;
    }

    // ── Dest = ORIGINAL patient. Debug send-reroute lives at single delivery seam
    //    (services/delivery/debug-deliver.ts), NOT here → persisted outbox row always
    //    carries real recipient (R1). ────────────────────────────────────────────
    const dest = { phone: recipient.phone ?? null, zaloId: recipient.zaloId ?? null };

    // Use postCheckup template (611468 — "Chăm Sóc & Thăm Hỏi Sức Khỏe") for post-prescription
    // return reminders. appointmentReminder (550633) is reserved for mini-app booking reminders.
    const templateParams = buildFollowupTemplateParams(
      event.client_full_name,
      event.prescription_code,
      doctorName,
      nextExamDate,
      prescCreatedAt,
    );
    const outboxPayload = buildTemplatePayload(dest, "postCheckup", templateParams);

    await withTransaction(async (c) => {
      await markEventDone(event.id, c);
      await enqueueOutbox(
        {
          dedupKey:      buildDedupKey("workflow_event", event.prescription_code, event.event_type),
          aggregateType: "workflow_event",
          aggregateId:   event.prescription_code,
          channel:       dest.zaloId ? "oa" : "zbs",
          templateId:    outboxPayload.templateId,
          payload:       outboxPayload,
        },
        c,
      );
    });
    enqueued = true;
    logger.info(SVC, `${event.id} done — return reminder enqueued`);
  } catch (err) {
    // The try/catch guards ONLY the enqueue transaction (Invariant 1). A thrown
    // enqueue failure marks the event 'failed'; the F4 reconciler re-drives it.
    const error = err instanceof Error ? err.message : String(err);
    logger.error(SVC, `${event.id} enqueue failed: ${error}`);
    try {
      await markEventFailed(event.id, `enqueue failed: ${error}`);
    } catch (writeErr) {
      logger.error(SVC, `${event.id} failed to persist enqueue-failure`, { err: String(writeErr) });
    }
    return;
  }

  // ── Post-commit: schedule post_checkup ────────────────────────────────────
  // Isolated from the enqueue try/catch (F4): once the intent is enqueued and the
  // event is 'done', a downstream scheduling failure must NEVER flip it back to
  // 'failed' — re-driving would duplicate the message.
  if (!enqueued || !nextExamDate) return;

  try {
    // Schedule post_checkup: next_exam_date + config.workflows.postCheckupLeadMs (default 3 days).
    // Keep created_at clock time so sends are distributed across the day.
    const postCheckupAt = new Date(nextExamDate.getTime() + config.workflows.postCheckupLeadMs);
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
