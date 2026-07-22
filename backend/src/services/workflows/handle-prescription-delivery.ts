/**
 * handle-prescription-delivery.ts — Fires a prescription_delivery event.
 *
 * On a newly-detected prescription the handler durably captures the intent to
 * notify the patient: it marks the event 'done' and enqueues an outbox_messages
 * row IN THE SAME TRANSACTION (Invariant 7). The F2 delivery worker drains the
 * outbox and performs the actual Zalo send with retry/backoff/dead-letter — this
 * handler NEVER sends inline and carries NO event-level retry stack (Invariant 1).
 *
 * next_exam_date handling is unchanged. If set: enqueue the template, then schedule
 * the return_reminder for next_exam_date - 1 day (after the enqueue commits).
 * If null (nurse forgot): the ZBS `next_date` field is type 11 (DATE) and rejects
 * non-date strings with -1124, so a +7-day fallback is substituted so the
 * notification still goes out. No return_reminder (and therefore no post_checkup)
 * is scheduled — the fallback date is fake.
 *
 * Gated by the single `notifications_enabled` settings row — when off, the event is
 * marked skipped (not failed) and NO outbox row is written (Invariant 6: the gate
 * stays producer-side).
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
  createWorkflowEvent,
}                                         from "../../shared/db/workflows";
import type { WorkflowEventWithPatient }  from "../../shared/db/workflows";
import { isNotificationsEnabled }         from "../../shared/db/notifications";
import { enqueueOutbox, buildDedupKey }   from "../../shared/db/outbox";
import { buildTemplatePayload }           from "../../shared/zalo/outbox-envelope";
import { parseEventPayload }              from "./event-schemas";
import type { ZaloSendFn }                from "./zalo-delivery";
import { formatVnDate }                    from "./message-formatters";

const SVC = "workflow:prescription-delivery";

/**
 * Prescriptions imported more than 24 hours ago are considered stale.
 * This happens when a server is restarted after a long downtime and processes a
 * backlog of old imports. Sending stale notifications would confuse patients.
 * The event is marked skipped (not failed) — the import cycle is recorded,
 * but no outbox row is written and no return_reminder is created.
 */
const STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

// ZBS `next_date` is type 11 (DATE); non-date strings return Zalo -1124.
// When the nurse didn't pick a return date, default to +7 days so the message
// still goes out — but skip downstream events (the fallback is fake).
const FALLBACK_DAYS = 7;

export async function handlePrescriptionDelivery(
  event:      WorkflowEventWithPatient,
  // Retained only so existing callers (run-workflow) keep their call signature.
  // The delivery seam moved to the outbox — this handler no longer sends inline.
  _zaloSend?: ZaloSendFn,
): Promise<void> {
  await markEventRunning(event.id);

  // Outputs of the enqueue phase, consumed by the post-commit scheduling phase.
  let nextExamDate:   Date | null = null;
  let prescCreatedAt: Date | null = null;
  let payloadIso:     string | null = null;
  let enqueued = false;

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
    const templateNextDate = nextExamDate
      ?? new Date(Date.now() + FALLBACK_DAYS * 86400_000);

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
    //    so routeRecipient passes the real recipient through unchanged). The
    //    reroute only swaps the DESTINATION — the dedup_key below stays keyed on
    //    the stable (prescription_code, event_type) tuple, never on `routed.*`. ──
    const routed = routeRecipient(recipient, {
      zaloId: config.debug.notifyOverrideZaloId,
      phone:  config.debug.notifyOverridePhone,
    });
    const dest = { phone: routed.phone ?? null, zaloId: routed.zaloId ?? null };

    // ── Durably capture intent: mark done + enqueue in ONE transaction ───────
    const outboxPayload = buildTemplatePayload(dest, "examConfirm", {
      customer_name: event.client_full_name ?? "Bệnh nhân",
      id:            event.prescription_code,
      doctor_name:   doctorName || "Bác sĩ phòng khám",
      next_date:     formatVnDate(templateNextDate),
    });

    await withTransaction(async (c) => {
      await markEventDone(event.id, c);                              // 'done' = intent durably captured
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
    logger.info(SVC, `${event.id} done — prescription delivery enqueued`);
  } catch (err) {
    // The try/catch now guards ONLY the enqueue transaction (Invariant 1 — no
    // event-level retry stack). A thrown enqueue failure rolls the transaction
    // back (the event stays 'running'), so we mark it 'failed'; the F4 reconciler
    // re-drives it later. We NEVER re-send inline.
    const error = err instanceof Error ? err.message : String(err);
    logger.error(SVC, `${event.id} enqueue failed: ${error}`);
    try {
      await markEventFailed(event.id, `enqueue failed: ${error}`);
    } catch (writeErr) {
      logger.error(SVC, `${event.id} failed to persist enqueue-failure`, { err: String(writeErr) });
    }
    return;
  }

  // ── Post-commit: schedule return_reminder ─────────────────────────────────
  // Isolated from the enqueue try/catch (F4): once the intent is durably enqueued
  // and the event is marked 'done', a downstream scheduling failure must NEVER
  // flip the event back to 'failed' — that would re-drive the row and duplicate
  // the notification.
  if (!enqueued) return;

  try {
    if (!nextExamDate) {
      logger.warn(SVC, `${event.id} no next_exam_date — enqueued with +${FALLBACK_DAYS}d fallback; return_reminder + post_checkup skipped`);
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
