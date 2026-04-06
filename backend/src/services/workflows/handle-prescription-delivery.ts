/**
 * handle-prescription-delivery.ts — Fires a prescription_delivery event.
 *
 * Fetches medicines fresh from DB, sends the list via Zalo,
 * then creates the appointment_reminder event scheduled for next_exam_date - 1 day.
 * If next_exam_date_unix is null, logs a warning and ends the cycle (no reminder created).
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
import { formatMedicineList, type MedicineRow } from "./message-formatters";
import { defaultZaloSend, type ZaloSendFn } from "./zalo-delivery";
import { refreshOnePrescriptionByCode }   from "../crawler/single";

const SVC = "workflow:prescription-delivery";

/** Threshold: prescriptions updated within 2 hours may still be edited by staff. */
const FRESH_THRESHOLD_MS = 2 * 60 * 60 * 1000;

export async function handlePrescriptionDelivery(
  event:       WorkflowEventWithPatient,
  zaloSend:    ZaloSendFn = defaultZaloSend,
  refreshFn:   (code: string) => Promise<boolean> = refreshOnePrescriptionByCode,
): Promise<void> {
  await markEventRunning(event.id);

  try {
    const payload = parseEventPayload("prescription_delivery", event.payload);

    // ── Staleness guard: re-sync from vietmis if prescription is < 2h old ───
    // Prescriptions created/updated recently may still be edited by nurses or
    // doctors. Re-fetch before sending to guarantee the medicine list is current.
    const ageRes = await query<{ last_synced_at: Date | null }>(
      "SELECT last_synced_at FROM vietmis_prescriptions WHERE prescription_code = $1",
      [event.prescription_code],
    );
    const updatedAt = ageRes.rows[0]?.last_synced_at ?? null;
    if (updatedAt !== null && Date.now() - updatedAt.getTime() < FRESH_THRESHOLD_MS) {
      logger.info(SVC, `${event.id} prescription is fresh (<2h) — re-fetching from vietmis`);
      const resynced = await refreshFn(event.prescription_code);
      if (!resynced) {
        logger.warn(SVC, `${event.id} vietmis re-fetch failed — proceeding with cached DB data`);
      }
    }

    // Fetch medicines fresh from DB (may have just been updated by re-sync above)
    const medsRes = await query<MedicineRow>(
      `SELECT name, quantity, unit, usage
         FROM vietmis_prescription_medicines
        WHERE prescription_code = $1
        ORDER BY sort_order`,
      [event.prescription_code],
    );

    const nextExamDate = payload.next_exam_date_iso ? new Date(payload.next_exam_date_iso) : null;

    const text = formatMedicineList(
      event.client_full_name,
      event.prescription_code,
      nextExamDate,
      medsRes.rows,
    );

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
    logger.info(SVC, `${event.id} done — medicine list sent`, { msgId });

    if (!nextExamDate) {
      logger.warn(SVC, `${event.id} no next_exam_date — appointment_reminder not created`);
      return;
    }

    // Schedule appointment_reminder: next_exam_date - 1 day, at midnight UTC
    const reminderDate = new Date(nextExamDate.getTime() - 86400_000);
    reminderDate.setUTCHours(0, 0, 0, 0);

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
