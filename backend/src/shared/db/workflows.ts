/**
 * shared/db/workflows.ts — Type-safe helpers for patient_workflows + patient_workflow_events.
 *
 * Called by:
 *   services/workflows/   (create events, query pending, mark transitions)
 *   services/scheduler/   (upsert workflow when new prescription detected)
 *
 * Never import from services/ — this is a shared library.
 */

import { query, type Queryable } from "../../db/client";
import { v7 as uuidv7 } from "uuid";
import type { PatientWorkflow, PatientWorkflowEvent, WorkflowEventStatus } from "../schema";

// ── Join result used by event handlers ───────────────────────────────────────

export type WorkflowEventWithPatient = PatientWorkflowEvent & {
  patient_id:              string;        // from patient_workflows
  patient_code:            string;        // from patient_workflows
  client_full_name:        string | null; // from clients
  client_phone_normalized: string | null; // from clients
  client_zalo_contact_id:  string | null; // from clients
};

// ── Upsert patient workflow (one per patient) ────────────────────────────────

export async function upsertPatientWorkflow(opts: {
  patientId:   string;
  patientCode: string;
}): Promise<string> {
  const id = uuidv7();
  await query(
    `INSERT INTO patient_workflows (id, patient_id, patient_code)
     VALUES ($1, $2, $3)
     ON CONFLICT (patient_id) DO UPDATE SET updated_at = NOW()`,
    [id, opts.patientId, opts.patientCode],
  );
  const res = await query<{ id: string }>(
    "SELECT id FROM patient_workflows WHERE patient_id = $1",
    [opts.patientId],
  );
  return res.rows[0]!.id;
}

export async function getWorkflowByPatientCode(
  patientCode: string,
): Promise<PatientWorkflow | null> {
  const res = await query<PatientWorkflow>(
    "SELECT * FROM patient_workflows WHERE patient_code = $1",
    [patientCode],
  );
  return res.rows[0] ?? null;
}

// ── Events ───────────────────────────────────────────────────────────────────

export async function createWorkflowEvent(opts: {
  workflowId:       string;
  prescriptionCode: string;
  eventType:        string;
  payload:          Record<string, unknown>;
  scheduledAt?:     Date | null;
}): Promise<string> {
  const id = uuidv7();
  await query(
    `INSERT INTO patient_workflow_events
       (id, workflow_id, prescription_code, event_type, payload, scheduled_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (workflow_id, prescription_code, event_type) DO NOTHING`,
    [id, opts.workflowId, opts.prescriptionCode, opts.eventType,
     JSON.stringify(opts.payload), opts.scheduledAt ?? null],
  );
  const res = await query<{ id: string }>(
    `SELECT id FROM patient_workflow_events
      WHERE workflow_id = $1 AND prescription_code = $2 AND event_type = $3`,
    [opts.workflowId, opts.prescriptionCode, opts.eventType],
  );
  return res.rows[0]!.id;
}

export async function hasWorkflowEvent(
  workflowId:       string,
  prescriptionCode: string,
  eventType:        string,
): Promise<boolean> {
  const res = await query<{ exists: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM patient_workflow_events
        WHERE workflow_id = $1 AND prescription_code = $2 AND event_type = $3
     ) AS exists`,
    [workflowId, prescriptionCode, eventType],
  );
  return res.rows[0]?.exists ?? false;
}

/** Mark all pending events for this workflow that belong to older prescription codes as skipped. */
export async function supersedePendingEvents(
  workflowId:              string,
  currentPrescriptionCode: string,
): Promise<number> {
  const res = await query(
    `UPDATE patient_workflow_events
        SET status = 'skipped', executed_at = NOW()
      WHERE workflow_id        = $1
        AND prescription_code != $2
        AND status            = 'pending'`,
    [workflowId, currentPrescriptionCode],
  );
  return res.rowCount ?? 0;
}

/** Query pending events of a given type, optionally filtered to those due by a date. */
export async function getPendingEvents(
  eventType:  string,
  opts: { byDate?: Date; ignoreSchedule?: boolean; limit?: number; prescriptionCode?: string } = {},
): Promise<WorkflowEventWithPatient[]> {
  const dateClause = opts.ignoreSchedule
    ? ""
    : "AND (pwe.scheduled_at IS NULL OR pwe.scheduled_at <= $2::timestamptz)";
  const params: unknown[] = [eventType];
  if (!opts.ignoreSchedule) params.push(opts.byDate ?? new Date());

  const prescClause = opts.prescriptionCode
    ? `AND pwe.prescription_code = $${params.length + 1}`
    : "";
  if (opts.prescriptionCode) params.push(opts.prescriptionCode);

  const safeLimit = Number.isFinite(opts.limit) && (opts.limit ?? 0) > 0
    ? Math.floor(opts.limit!)
    : 100;

  // F5: LEFT JOIN clients (was INNER JOIN). If the clients row is deleted while
  // a pending event still exists, the row must remain visible to the drain
  // tick — otherwise it sits 'pending' forever, draining nothing, accumulating.
  // Recipient fields end up null, the handler-level "no phone" guard then marks
  // it failed cleanly. failOrphanedPendingEvents() also sweeps these proactively.
  const res = await query<WorkflowEventWithPatient>(
    `SELECT
       pwe.*,
       pw.patient_id,
       pw.patient_code,
       c.full_name                                        AS client_full_name,
       COALESCE(c.phone_normalized, vp.phone_normalized)  AS client_phone_normalized,
       c.zalo_contact_id                                  AS client_zalo_contact_id
     FROM patient_workflow_events pwe
     JOIN patient_workflows pw ON pw.id = pwe.workflow_id
     LEFT JOIN clients c ON c.id = pw.patient_id
     LEFT JOIN vietmis_patients vp ON vp.patient_code = pw.patient_code
     WHERE pwe.event_type = $1
       AND pwe.status     = 'pending'
       ${dateClause}
       ${prescClause}
     ORDER BY pwe.scheduled_at ASC NULLS FIRST
     LIMIT ${safeLimit}`,
    params,
  );
  return res.rows;
}

/**
 * F5: sweep pending events whose patient_workflow has no live client row.
 * These can occur when a clients row is deleted by NocoDB / integrity-check
 * after the event was created. Without this sweep the LEFT JOIN above would
 * keep them visible forever; with it, they fail cleanly with a typed error so
 * downstream tools can distinguish 'no Zalo data' from 'orphaned by cleanup'.
 */
export async function failOrphanedPendingEvents(): Promise<number> {
  const res = await query(
    `UPDATE patient_workflow_events pwe
        SET status      = 'failed',
            payload     = jsonb_set(COALESCE(pwe.payload, '{}'), '{error}', to_jsonb('orphaned: no live client row'::text)),
            executed_at = NOW()
       FROM patient_workflows pw
      WHERE pwe.workflow_id = pw.id
        AND pwe.status      = 'pending'
        AND (
          pw.patient_id IS NULL
          OR NOT EXISTS (SELECT 1 FROM clients c WHERE c.id = pw.patient_id)
        )`,
  );
  return res.rowCount ?? 0;
}

// ── Event status transitions ─────────────────────────────────────────────────

export async function markEventRunning(eventId: string): Promise<void> {
  await query(
    "UPDATE patient_workflow_events SET status = 'running' WHERE id = $1",
    [eventId],
  );
}

/**
 * Mark an event 'done'. Accepts an optional `exec` (a PoolClient bound to an open
 * transaction) so the F3 producer handlers can advance the event IN THE SAME
 * transaction as the outbox enqueue (Invariant 7). Defaults to the shared pool.
 */
export async function markEventDone(eventId: string, exec?: Queryable): Promise<void> {
  const sql = "UPDATE patient_workflow_events SET status = 'done', executed_at = NOW() WHERE id = $1";
  if (exec) {
    await exec.query(sql, [eventId]);
  } else {
    await query(sql, [eventId]);
  }
}

/** Structured Zalo error context persisted alongside a failed/retried event. */
export interface SendFailureMeta {
  /** Numeric Zalo error code (e.g. -137, -1124), when the failure was a ZaloApiError. */
  code?: number | null;
  /** Zalo error category (e.g. "payment", "template", "auth"). */
  category?: string | null;
}

/**
 * Merge {error, error_code, error_category} into payload with the jsonb `||`
 * operator so existing keys (next_exam_date_iso, attempts, …) are preserved.
 */
function failurePatch(error: string, meta: SendFailureMeta): string {
  return JSON.stringify({
    error,
    error_code:     meta.code ?? null,
    error_category: meta.category ?? null,
  });
}

export async function markEventFailed(
  eventId: string,
  error: string,
  meta: SendFailureMeta = {},
): Promise<void> {
  await query(
    `UPDATE patient_workflow_events
        SET status      = 'failed',
            payload     = COALESCE(payload, '{}') || $2::jsonb,
            executed_at = NOW()
      WHERE id = $1`,
    [eventId, failurePatch(error, meta)],
  );
}

/**
 * Reset a transiently-failed event back to 'pending' so the next drain tick
 * re-attempts it (natural ~5-min backoff). Records the attempt count and last
 * error/code in payload. Used for recoverable failures — a missing token file,
 * a network blip, a retryable ZaloApiError — where terminal-failing would strand
 * the send forever (the drain loop only processes 'pending' rows).
 */
export async function markEventForRetry(
  eventId: string,
  error: string,
  attempt: number,
  meta: SendFailureMeta = {},
): Promise<void> {
  const patch = JSON.stringify({
    error,
    error_code:     meta.code ?? null,
    error_category: meta.category ?? null,
    attempts:       attempt,
  });
  await query(
    `UPDATE patient_workflow_events
        SET status      = 'pending',
            payload     = COALESCE(payload, '{}') || $2::jsonb,
            executed_at = NOW()
      WHERE id = $1`,
    [eventId, patch],
  );
}

/**
 * Mark an event 'skipped' (terminal, no message sent). Optional `reason` is merged
 * into payload.skip_reason so a no-fault skip (notifications off, no recipient on
 * file) stays queryable without polluting the failure counters. Skipped events are
 * counted as neither delivered nor failed by the healthcheck, and are NOT re-driven
 * by the reconciler — unlike 'failed'.
 */
export async function markEventSkipped(eventId: string, reason?: string): Promise<void> {
  if (reason === undefined) {
    await query(
      "UPDATE patient_workflow_events SET status = 'skipped', executed_at = NOW() WHERE id = $1",
      [eventId],
    );
    return;
  }
  await query(
    `UPDATE patient_workflow_events
        SET status      = 'skipped',
            payload     = COALESCE(payload, '{}') || $2::jsonb,
            executed_at = NOW()
      WHERE id = $1`,
    [eventId, JSON.stringify({ skip_reason: reason })],
  );
}

/** Phase 3 orphan scan: skip pending events whose prescription_code is not the newest for their patient. */
export async function skipOrphanedPendingEvents(): Promise<number> {
  const res = await query(
    `UPDATE patient_workflow_events pwe
        SET status = 'skipped', executed_at = NOW()
       FROM patient_workflows pw
      WHERE pwe.workflow_id  = pw.id
        AND pwe.status       = 'pending'
        AND pwe.prescription_code != (
          SELECT vp.prescription_code
            FROM vietmis_prescriptions vp
           WHERE vp.patient_code = pw.patient_code
           ORDER BY vp.created_at DESC NULLS LAST, vp.id DESC
           LIMIT 1
        )`,
  );
  return res.rowCount ?? 0;
}
