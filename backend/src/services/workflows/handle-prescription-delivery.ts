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
 * STALE HANDLING (two axes, independent):
 *   - staleness   = the *prescription* was created >24h ago (imported late).
 *   - revisit     = next_exam_date_at is an ABSOLUTE date (prescription date +
 *                   interval), NOT relative to today.
 * A stale prescription NEVER sends a late exam-confirm (would confuse the patient).
 * But the return_reminder must still fire near the revisit, so:
 *   - stale + revisit still upcoming (>= today VN) → deny the exam-confirm, but
 *     STILL schedule the return_reminder (patient gets nothing today, gets the
 *     revisit reminder later); event marked 'skipped'.
 *   - stale + revisit passed / null            → skip the whole workflow, no
 *     downstream events; event marked 'skipped'.
 * Everything downstream is idempotent (createWorkflowEvent + enqueueOutbox are
 * ON CONFLICT DO NOTHING), so a reimport of the same prescription code never
 * duplicates or overrides an event/notification that already fired.
 *
 * Gated by the single `notifications_enabled` settings row — when off, the event is
 * marked skipped (not failed) and NO outbox row is written (Invariant 6: the gate
 * stays producer-side).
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
import type { ZaloSendFn }                from "./zalo-delivery";
import { formatVnDate }                    from "./message-formatters";

const SVC = "workflow:prescription-delivery";

// Unit constants (not policy — the tunable thresholds live in config.workflows).
const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
// Vietnam is UTC+7, no DST — used to derive "today" for the revisit-in-range check.
const VN_OFFSET_MS = 7 * MS_PER_HOUR;

/** Epoch ms of the most recent VN midnight at or before `nowMs`. */
function startOfTodayVnMs(nowMs: number): number {
  const vn = new Date(nowMs + VN_OFFSET_MS);
  return Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate()) - VN_OFFSET_MS;
}

/**
 * A revisit is still worth a reminder when its (absolute) date is today (VN) or
 * later. next_exam_date_at is stored as a date at midnight, so same-day revisits
 * count as upcoming — their reminder (revisit - 1 day) simply fires immediately.
 */
function isRevisitUpcoming(nextExamDate: Date, nowMs: number): boolean {
  return nextExamDate.getTime() >= startOfTodayVnMs(nowMs);
}

/**
 * Create the return_reminder event for `next_exam_date - 1 day`, preserving the
 * prescription's original created_at clock time so sends stay spread across the
 * day (avoids a burst at midnight). Idempotent via createWorkflowEvent's
 * ON CONFLICT (workflow_id, prescription_code, event_type) DO NOTHING — a reimport
 * never creates a second reminder or overrides one that already fired. May throw;
 * the caller decides whether a failure should re-drive the event.
 */
async function scheduleReturnReminder(
  event:          WorkflowEventWithPatient,
  nextExamDate:   Date,
  prescCreatedAt: Date | null,
  payloadIso:     string | null,
): Promise<void> {
  const reminderDate = new Date(nextExamDate.getTime() - config.workflows.reminderLeadMs);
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
}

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

    prescCreatedAt = infoRes.rows[0]?.effective_created_at ?? null;
    nextExamDate = payload.next_exam_date_iso ? new Date(payload.next_exam_date_iso) : null;

    // ── Stale guard: a prescription created >24h ago never sends a late exam-confirm ──
    const isStale =
      prescCreatedAt !== null &&
      Date.now() - prescCreatedAt.getTime() > config.workflows.staleThresholdMs;
    if (isStale) {
      const ageHours = Math.floor((Date.now() - prescCreatedAt!.getTime()) / MS_PER_HOUR);

      // Revisit still upcoming → deny the exam-confirm but keep the reminder alive,
      // so a patient examined days ago still gets the revisit reminder on schedule.
      if (nextExamDate !== null && isRevisitUpcoming(nextExamDate, Date.now())) {
        try {
          await scheduleReturnReminder(event, nextExamDate, prescCreatedAt, payloadIso);
          await markEventSkipped(event.id);
          logger.info(
            SVC,
            `${event.id} stale (${ageHours}h): exam-confirm denied, return_reminder scheduled (revisit upcoming)`,
            { prescriptionCode: event.prescription_code, ageHours, nextExam: nextExamDate.toISOString() },
          );
        } catch (err) {
          // Reminder scheduling failed — mark failed so the F4 reconciler re-drives
          // (idempotent create makes the retry safe; no message was sent).
          const error = err instanceof Error ? err.message : String(err);
          logger.error(SVC, `${event.id} stale: return_reminder scheduling failed: ${error}`);
          try {
            await markEventFailed(event.id, `stale: return_reminder scheduling failed: ${error}`);
          } catch (writeErr) {
            logger.error(SVC, `${event.id} failed to persist stale-schedule failure`, { err: String(writeErr) });
          }
        }
        return;
      }

      // Revisit already passed (or none) → nothing downstream is useful. Full skip.
      await markEventSkipped(event.id);
      logger.info(
        SVC,
        `${event.id} skipped: prescription ${event.prescription_code} is ${ageHours}h old and revisit is out of range/null — full workflow skipped`,
        { prescriptionCode: event.prescription_code, ageHours, nextExam: nextExamDate?.toISOString() ?? null },
      );
      return;
    }

    const doctorName = infoRes.rows[0]?.doctor_name ?? "";
    const templateNextDate = nextExamDate
      ?? new Date(Date.now() + config.workflows.fallbackRevisitDays * MS_PER_DAY);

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
      logger.warn(SVC, `${event.id} no next_exam_date — enqueued with +${config.workflows.fallbackRevisitDays}d fallback; return_reminder + post_checkup skipped`);
      return;
    }

    await scheduleReturnReminder(event, nextExamDate, prescCreatedAt, payloadIso);
    logger.info(SVC, `${event.id} return_reminder scheduled`, {
      scheduledAt: new Date(nextExamDate.getTime() - config.workflows.reminderLeadMs).toISOString(),
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.error(SVC, `${event.id} return_reminder scheduling failed (event remains 'done'): ${error}`);
  }
}
