/**
 * handle-post-checkup.ts — Fires a post_checkup event.
 *
 * The handler durably captures the intent to notify: it marks the event 'done' and
 * enqueues an outbox_messages row IN THE SAME TRANSACTION (Invariant 7); the F2
 * worker performs the actual send. No inline send, no event-level retry stack
 * (Invariant 1).
 *
 * Gated by the single `notifications_enabled` settings row — when off, the event is
 * marked skipped (cycle still recorded, no outbox row written).
 *
 * This is the final event in a prescription cycle — no next event is created.
 */

import { query, withTransaction }         from "../../db/client";
import { logger }                         from "../../shared/logger";
import {
  markEventRunning,
  markEventDone,
  markEventFailed,
  markEventSkipped,
}                                         from "../../shared/db/workflows";
import type { WorkflowEventWithPatient }  from "../../shared/db/workflows";
import { isNotificationsEnabled }         from "../../shared/db/notifications";
import { enqueueOutbox, buildDedupKey }   from "../../shared/db/outbox";
import { buildTemplatePayload }           from "../../shared/zalo/outbox-envelope";
import { buildFollowupTemplateParams }    from "./message-formatters";
import type { ZaloSendFn }                from "./zalo-delivery";

const SVC = "workflow:post-checkup";

export async function handlePostCheckup(
  event: WorkflowEventWithPatient,
  // Retained only so existing callers (run-workflow) keep their call signature.
  // The delivery seam moved to the outbox — this handler no longer sends inline.
  _opts: { zaloSend?: ZaloSendFn } = {},
): Promise<void> {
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
    logger.info(SVC, `${event.id} done — post-checkup enqueued, cycle complete`);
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
  }
}
