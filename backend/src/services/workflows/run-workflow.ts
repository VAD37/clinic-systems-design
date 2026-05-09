/**
 * run-workflow.ts — Workflow runners called by scheduler cron jobs and admin commands.
 *
 * Three per-type runners (called by scheduler):
 *   runPendingPrescriptionDeliveries() — incremental-prescription-refresh fires due events
 *   runPendingReturnReminders()        — cron-reminder-check (default every 5 min)
 *   runPendingPostCheckups()           — cron-post-exam-check (default every 5 min)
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
import { handleReturnReminder }           from "./handle-return-reminder";
import { handlePostCheckup }              from "./handle-post-checkup";
import type { ZaloSendFn }               from "./zalo-delivery";

const SVC = "workflow:run";

// ── Types ─────────────────────────────────────────────────────────────────────

type RunSummary = { processed: number; failed: number };

/**
 * Default per-run drain cap (F8). Sized to absorb a multi-hour backlog from
 * server downtime in one cron tick. The shared `getPendingEvents` helper
 * defaults to 100, which is too small for prod recovery scenarios; explicit
 * higher default lives here.
 */
const DEFAULT_DRAIN_LIMIT = 1000;

type RunOpts = {
  zaloSend?: ZaloSendFn;
  /** Max events to drain in a single call. Defaults to DEFAULT_DRAIN_LIMIT. */
  limit?: number;
};

// ── Internal: look up patient info from a prescription code ──────────────────

async function getPrescriptionInfo(
  prescriptionCode: string,
): Promise<{ patientCode: string; clientId: string; nextExamDate: Date | null } | null> {
  const res = await query<{
    patient_code:    string;
    client_id:       string | null;
    next_exam_date_at: Date | null;
  }>(
    `SELECT vp.patient_code, vpa.client_id, vp.next_exam_date_at
       FROM vietmis_prescriptions vp
       JOIN vietmis_patients vpa ON vpa.patient_code = vp.patient_code
      WHERE vp.prescription_code = $1`,
    [prescriptionCode],
  );
  const row = res.rows[0];
  if (!row || !row.client_id) return null;
  return {
    patientCode:  row.patient_code,
    clientId:     row.client_id,
    nextExamDate: row.next_exam_date_at,
  };
}

// ── Per-type runners (called by cron jobs) ────────────────────────────────────

export async function runPendingPrescriptionDeliveries(
  opts: RunOpts = {},
): Promise<RunSummary> {
  const limit = opts.limit ?? DEFAULT_DRAIN_LIMIT;
  const events  = await getPendingEvents("prescription_delivery", { byDate: new Date(), limit });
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

export async function runPendingReturnReminders(
  opts: RunOpts = {},
): Promise<RunSummary> {
  const limit = opts.limit ?? DEFAULT_DRAIN_LIMIT;
  // Also drain legacy "appointment_reminder" events created before the rename.
  const [newEvents, legacyEvents] = await Promise.all([
    getPendingEvents("return_reminder",       { byDate: new Date(), limit }),
    getPendingEvents("appointment_reminder" as "return_reminder", { byDate: new Date(), limit }),
  ]);
  const events = [...newEvents, ...legacyEvents];
  const summary: RunSummary = { processed: 0, failed: 0 };
  if (events.length === 0) return summary;

  logger.info(SVC, `Processing ${events.length} pending return_reminder event(s)`);
  for (const event of events) {
    try {
      await handleReturnReminder(event, opts.zaloSend);
      summary.processed++;
    } catch (err) {
      summary.failed++;
      logger.error(SVC, `return_reminder ${event.id} unhandled error`, { err: String(err) });
    }
  }
  return summary;
}

export async function runPendingPostCheckups(
  opts: RunOpts = {},
): Promise<RunSummary> {
  const limit = opts.limit ?? DEFAULT_DRAIN_LIMIT;
  const events  = await getPendingEvents("post_checkup", { byDate: new Date(), limit });
  const summary: RunSummary = { processed: 0, failed: 0 };
  if (events.length === 0) return summary;

  logger.info(SVC, `Processing ${events.length} pending post_checkup event(s)`);
  for (const event of events) {
    try {
      await handlePostCheckup(event, { zaloSend: opts.zaloSend });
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
  opts: { zaloSend?: ZaloSendFn } = {},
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
      payload:     { next_exam_date_iso: info.nextExamDate?.toISOString() ?? null },
      scheduledAt: new Date(), // fire immediately
    });
  }

  // Fire all pending events for this prescription code, ignoring scheduled_at
  const deliveryEvents = await getPendingEvents("prescription_delivery", { ignoreSchedule: true, prescriptionCode });
  for (const event of deliveryEvents) {
    await handlePrescriptionDelivery(event, opts.zaloSend);
  }

  const reminderEvents = await getPendingEvents("return_reminder", { ignoreSchedule: true, prescriptionCode });
  for (const event of reminderEvents) {
    await handleReturnReminder(event, opts.zaloSend);
  }

  const checkupEvents = await getPendingEvents("post_checkup", { ignoreSchedule: true, prescriptionCode });
  for (const event of checkupEvents) {
    await handlePostCheckup(event, { zaloSend: opts.zaloSend });
  }

  return { ok: true };
}
