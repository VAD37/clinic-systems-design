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
  markEventSkipped,
  createWorkflowEvent,
}                                         from "../../shared/db/workflows";
import type { WorkflowEventWithPatient }  from "../../shared/db/workflows";
import { parseEventPayload }              from "./event-schemas";
import { formatMedicineList }                         from "./message-formatters";
import { resolveZaloMedicineRows, type RawPrescriptionMedicine } from "../../shared/db/prescription-medicine-formatter";
import { defaultZaloSend, type ZaloSendFn } from "./zalo-delivery";
import { refreshOnePrescriptionByCode }   from "../crawler/single";

const SVC = "workflow:prescription-delivery";

/** Prescriptions updated within 2 hours may still be edited by staff — re-sync before send. */
const FRESH_THRESHOLD_MS = 2 * 60 * 60 * 1000;

/**
 * Prescriptions imported more than 24 hours ago are considered stale.
 * Sending medicine lists for old visits is confusing for patients and nurses.
 * The event is marked skipped (not failed) — the import cycle is recorded,
 * but no Zalo message is sent and no appointment_reminder is created.
 */
const STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

export async function handlePrescriptionDelivery(
  event:       WorkflowEventWithPatient,
  zaloSend:    ZaloSendFn = defaultZaloSend,
  refreshFn:   (code: string) => Promise<boolean> = refreshOnePrescriptionByCode,
): Promise<void> {
  await markEventRunning(event.id);

  try {
    const payload = parseEventPayload("prescription_delivery", event.payload);

    // ── Age check: fetch both last_synced_at (freshness) and created_at (staleness) ─
    const ageRes = await query<{
      last_synced_at: Date | null;
      effective_created_at: Date | null;
    }>(
      `SELECT
         last_synced_at,
         COALESCE(
           created_at,
           CASE
             WHEN NULLIF(created_date_raw, '') ~ '^\\d{2}/\\d{2}/\\d{4}\\s+\\d{2}:\\d{2}$'
             THEN to_timestamp(NULLIF(created_date_raw, ''), 'DD/MM/YYYY HH24:MI')
             WHEN NULLIF(created_date_raw, '') ~ '^\\d{2}/\\d{2}/\\d{4}$'
             THEN to_timestamp(NULLIF(created_date_raw, ''), 'DD/MM/YYYY')
             ELSE NULL
           END
         ) AS effective_created_at
       FROM vietmis_prescriptions
      WHERE prescription_code = $1`,
      [event.prescription_code],
    );

    // ── Stale guard: skip delivery if prescription was created more than 24h ago ───
    // This happens when a server is restarted after a long downtime and processes a
    // backlog of old imports. Sending stale medicine lists would confuse patients.
    const prescCreatedAt = ageRes.rows[0]?.effective_created_at ?? null;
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

    // ── Freshness guard: re-sync from vietmis if prescription is < 2h old ────
    // Prescriptions created/updated recently may still be edited by nurses or
    // doctors. Re-fetch before sending to guarantee the medicine list is current.
    const updatedAt = ageRes.rows[0]?.last_synced_at ?? null;
    if (updatedAt !== null && Date.now() - updatedAt.getTime() < FRESH_THRESHOLD_MS) {
      logger.info(SVC, `${event.id} prescription is fresh (<2h) — re-fetching from vietmis`);
      const resynced = await refreshFn(event.prescription_code);
      if (!resynced) {
        logger.warn(SVC, `${event.id} vietmis re-fetch failed — proceeding with cached DB data`);
      }
    }

    // Fetch medicines fresh from DB (may have just been updated by re-sync above)
    const medsRes = await query<RawPrescriptionMedicine>(
      `SELECT medicine_id, name, quantity, unit, usage
         FROM vietmis_prescription_medicines
        WHERE prescription_code = $1
        ORDER BY sort_order`,
      [event.prescription_code],
    );

    const nextExamDate = payload.next_exam_date_iso ? new Date(payload.next_exam_date_iso) : null;

    const formattedMeds = await resolveZaloMedicineRows(medsRes.rows);

    const text = formatMedicineList(
      event.client_full_name,
      event.prescription_code,
      nextExamDate,
      formattedMeds,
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
