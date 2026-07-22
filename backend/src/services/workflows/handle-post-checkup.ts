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
import { config }                         from "../../shared/config";
import { logger }                         from "../../shared/logger";
import { routeRecipient }                 from "../../shared/notify-route";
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

    // ── Recipient — no phone AND no zaloId is a terminal fail (as today) ──────
    const recipient = {
      phone:  event.client_phone_normalized,
      zaloId: event.client_zalo_contact_id,
    };
    if (!recipient.phone && !recipient.zaloId) {
      logger.warn(SVC, `${event.id} failed: no recipient (phone/zaloId) for patient_id=${event.patient_id}`);
      await markEventFailed(event.id, "no recipient (phone/zaloId)");
      return;
    }

    // ── Debug-only recipient reroute (inert in release: config.debug.* are null,
    //    so routeRecipient passes the real recipient through unchanged). Swaps only
    //    the DESTINATION — the dedup_key stays keyed on (prescription_code,
    //    event_type), never on `routed.*`. ─────────────────────────────────────
    const routed = routeRecipient(recipient, {
      zaloId: config.debug.notifyOverrideZaloId,
      phone:  config.debug.notifyOverridePhone,
    });
    const dest = { phone: routed.phone ?? null, zaloId: routed.zaloId ?? null };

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
