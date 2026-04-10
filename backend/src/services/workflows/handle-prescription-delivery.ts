/**
 * handle-prescription-delivery.ts — Fires a prescription_delivery event.
 *
 * Sends a brief Zalo notification (prescription code, patient name, phone) immediately
 * when a new prescription is detected. No Vietmis re-sync or medicine list — the cron
 * job fires right away and the message is always current at detection time.
 *
 * After sending, creates the appointment_reminder event scheduled for next_exam_date - 1 day.
 * If next_exam_date is null, logs a warning and ends the cycle (no reminder created).
 *
 * Enabled flag: when `enabled = false` the event is marked skipped (not failed).
 * Controlled by the `workflow_prescription_notification_enabled` settings key.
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
import { parseEventPayload }              from "./event-schemas";
import { defaultZaloSend, type ZaloSendFn } from "./zalo-delivery";
import { sendExamConfirm }                from "../../shared/zalo/templates";

const SVC = "workflow:prescription-delivery";

/**
 * Prescriptions imported more than 24 hours ago are considered stale.
 * This happens when a server is restarted after a long downtime and processes a
 * backlog of old imports. Sending stale notifications would confuse patients.
 * The event is marked skipped (not failed) — the import cycle is recorded,
 * but no Zalo message is sent and no appointment_reminder is created.
 */
const STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

export async function handlePrescriptionDelivery(
  event:    WorkflowEventWithPatient,
  zaloSend: ZaloSendFn = defaultZaloSend,
  enabled = true,
): Promise<void> {
  await markEventRunning(event.id);

  try {
    // ── Notification disabled: skip without sending ───────────────────────────
    if (!enabled) {
      logger.info(SVC, `${event.id} skipped: workflow_prescription_notification_enabled is off`);
      await markEventSkipped(event.id);
      return;
    }

    const payload = parseEventPayload("prescription_delivery", event.payload);

    // ── Age + doctor check ────────────────────────────────────────────────────
    const infoRes = await query<{
      effective_created_at: Date | null;
      doctor_name:          string | null;
    }>(
      `SELECT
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

    // ── Stale guard: skip if prescription was created more than 24h ago ───────
    const prescCreatedAt = infoRes.rows[0]?.effective_created_at ?? null;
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

    const doctorName   = infoRes.rows[0]?.doctor_name ?? "";
    const nextExamDate = payload.next_exam_date_iso ? new Date(payload.next_exam_date_iso) : null;

    // ── Send notification ─────────────────────────────────────────────────────
    // OA path (free): plain text if patient has a linked zalo_contact_id.
    // ZBS fallback (paid): examConfirm template 563442 if phone-only.
    let msgId: string | null = null;

    if (event.client_zalo_contact_id) {
      // OA text — free, no template required
      const text = [
        `📋 Đơn thuốc mới tại phòng khám`,
        `Mã đơn: ${event.prescription_code}`,
        `Bệnh nhân: ${event.client_full_name}`,
        event.client_phone_normalized ? `SĐT: ${event.client_phone_normalized}` : null,
        nextExamDate
          ? `Hẹn tái khám: ${nextExamDate.toLocaleDateString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })}`
          : null,
      ].filter(Boolean).join("\n");

      msgId = await zaloSend(event.client_zalo_contact_id, event.client_phone_normalized, text);
    } else if (event.client_phone_normalized) {
      // ZBS paid template 563442 — requires doctor_name and next_date
      try {
        const nextDateStr = nextExamDate
          ? nextExamDate.toLocaleDateString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })
          : "chưa có lịch";
        msgId = await sendExamConfirm(
          { phone: event.client_phone_normalized },
          {
            customer_name: event.client_full_name ?? "Bệnh nhân",
            id:            event.prescription_code,
            doctor_name:   doctorName || "Bác sĩ phòng khám",
            next_date:     nextDateStr,
          },
        );
      } catch (err) {
        logger.warn(SVC, `${event.id} ZBS send failed — continuing to schedule next event`, {
          error: String(err),
        });
      }
    }

    if (msgId === null && !event.client_phone_normalized && !event.client_zalo_contact_id) {
      logger.warn(SVC, `${event.id} skipped: no contact info for patient_id=${event.patient_id}`);
      await markEventFailed(event.id, "no zalo contact or phone");
      return;
    }

    await markEventDone(event.id);
    logger.info(SVC, `${event.id} done — prescription notification sent`, { msgId });

    if (!nextExamDate) {
      logger.warn(SVC, `${event.id} no next_exam_date — appointment_reminder not created`);
      return;
    }

    // Schedule appointment_reminder: next_exam_date - 24h.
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
      eventType:        "appointment_reminder",
      payload:          { next_exam_date_iso: payload.next_exam_date_iso },
      scheduledAt:      reminderDate,
    });

    logger.info(SVC, `${event.id} appointment_reminder scheduled`, {
      scheduledAt: reminderDate.toISOString(),
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await markEventFailed(event.id, error);
    logger.error(SVC, `${event.id} failed: ${error}`);
  }
}
