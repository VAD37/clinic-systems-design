/**
 * run-workflow.ts — Workflow runners called by scheduler cron jobs and admin commands.
 *
 * Three per-type runners (called by scheduler):
 *   runPendingPrescriptionDeliveries() — incremental-prescription-refresh fires due events
 *   runPendingAppointmentReminders()  — cron-reminder-check (daily 6AM VN)
 *   runPendingPostCheckups()          — cron-post-exam-check (daily 7PM VN)
 *
 * Manual trigger (admin command + tests):
 *   runWorkflowForPrescription(prescriptionCode, opts) — fires all pending events immediately
 */

import { query }                          from "../../db/client";
import { logger }                         from "../../shared/logger";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  hasWorkflowEvent,
  supersedePendingEvents,
  getPendingEvents,
}                                         from "../../shared/db/workflows";
import { handlePrescriptionDelivery }     from "./handle-prescription-delivery";
import { handleAppointmentReminder }      from "./handle-appointment-reminder";
import { handlePostCheckup }              from "./handle-post-checkup";
import type { ZaloSendFn }               from "./zalo-delivery";

const SVC = "workflow:run";

// ── Types ─────────────────────────────────────────────────────────────────────

type RunSummary = { processed: number; failed: number };

// ── Internal: look up patient info from a prescription code ──────────────────

async function getPrescriptionInfo(
  prescriptionCode: string,
): Promise<{ patientCode: string; clientId: string; nextExamDateUnix: number | null } | null> {
  const res = await query<{
    patient_code:        string;
    client_id:           string | null;
    next_exam_date_unix: number | null;
  }>(
    `SELECT vp.patient_code, vpa.client_id, vp.next_exam_date AS next_exam_date_unix
       FROM vietmis_prescriptions vp
       JOIN vietmis_patients vpa ON vpa.patient_code = vp.patient_code
      WHERE vp.prescription_code = $1`,
    [prescriptionCode],
  );
  const row = res.rows[0];
  if (!row || !row.client_id) return null;
  // pg returns BIGINT as string; coerce to number for payload validation
  const rawNext = row.next_exam_date_unix;
  const nextExamDateUnix = rawNext == null ? null : Number(rawNext);
  return {
    patientCode:      row.patient_code,
    clientId:         row.client_id,
    nextExamDateUnix,
  };
}

// ── Per-type runners (called by cron jobs) ────────────────────────────────────

export async function runPendingPrescriptionDeliveries(
  opts: { zaloSend?: ZaloSendFn } = {},
): Promise<RunSummary> {
  const events  = await getPendingEvents("prescription_delivery", { byDate: new Date() });
  const summary: RunSummary = { processed: 0, failed: 0 };
  if (events.length === 0) return summary;

  logger.info(SVC, `Processing ${events.length} pending prescription_delivery event(s)`);
  for (const event of events) {
    try {
      await handlePrescriptionDelivery(event, opts.zaloSend);
      summary.processed++;
    } catch (err) {
      summary.failed++;
      logger.error(SVC, `prescription_delivery ${event.id} unhandled error`, { err: String(err) });
    }
  }
  return summary;
}

export async function runPendingAppointmentReminders(
  opts: { zaloSend?: ZaloSendFn } = {},
): Promise<RunSummary> {
  const events  = await getPendingEvents("appointment_reminder", { byDate: new Date() });
  const summary: RunSummary = { processed: 0, failed: 0 };
  if (events.length === 0) return summary;

  logger.info(SVC, `Processing ${events.length} pending appointment_reminder event(s)`);
  for (const event of events) {
    try {
      await handleAppointmentReminder(event, opts.zaloSend);
      summary.processed++;
    } catch (err) {
      summary.failed++;
      logger.error(SVC, `appointment_reminder ${event.id} unhandled error`, { err: String(err) });
    }
  }
  return summary;
}

export async function runPendingPostCheckups(
  opts: { enabled: boolean; zaloSend?: ZaloSendFn } = { enabled: true },
): Promise<RunSummary> {
  const events  = await getPendingEvents("post_checkup", { byDate: new Date() });
  const summary: RunSummary = { processed: 0, failed: 0 };
  if (events.length === 0) return summary;

  logger.info(SVC, `Processing ${events.length} pending post_checkup event(s)`);
  for (const event of events) {
    try {
      await handlePostCheckup(event, { enabled: opts.enabled, zaloSend: opts.zaloSend });
      summary.processed++;
    } catch (err) {
      summary.failed++;
      logger.error(SVC, `post_checkup ${event.id} unhandled error`, { err: String(err) });
    }
  }
  return summary;
}

// ── Manual trigger — fires all pending events for a prescription immediately ──

export async function runWorkflowForPrescription(
  prescriptionCode: string,
  opts: { zaloSend?: ZaloSendFn; postCheckupEnabled?: boolean } = {},
): Promise<{ ok: boolean; error?: string }> {
  const info = await getPrescriptionInfo(prescriptionCode);
  if (!info) {
    return { ok: false, error: `Prescription ${prescriptionCode} not found or has no client link` };
  }

  const workflowId = await upsertPatientWorkflow({
    patientId:   info.clientId,
    patientCode: info.patientCode,
  });

  // Skip old pending events from previous prescription codes
  const skipped = await supersedePendingEvents(workflowId, prescriptionCode);
  if (skipped > 0) {
    logger.info(SVC, `Superseded ${skipped} stale event(s) for workflow ${workflowId}`);
  }

  // Create prescription_delivery if it doesn't exist yet
  const alreadyExists = await hasWorkflowEvent(workflowId, prescriptionCode, "prescription_delivery");
  if (!alreadyExists) {
    await createWorkflowEvent({
      workflowId,
      prescriptionCode,
      eventType:   "prescription_delivery",
      payload:     { next_exam_date_unix: info.nextExamDateUnix },
      scheduledAt: new Date(), // fire immediately
    });
  }

  // Fire all pending events for this prescription code, ignoring scheduled_at
  const deliveryEvents = await getPendingEvents("prescription_delivery", { ignoreSchedule: true, prescriptionCode });
  for (const event of deliveryEvents) {
    await handlePrescriptionDelivery(event, opts.zaloSend);
  }

  const reminderEvents = await getPendingEvents("appointment_reminder", { ignoreSchedule: true, prescriptionCode });
  for (const event of reminderEvents) {
    await handleAppointmentReminder(event, opts.zaloSend);
  }

  const checkupEvents = await getPendingEvents("post_checkup", { ignoreSchedule: true, prescriptionCode });
  for (const event of checkupEvents) {
    await handlePostCheckup(event, {
      enabled:  opts.postCheckupEnabled ?? true,
      zaloSend: opts.zaloSend,
    });
  }

  return { ok: true };
}
