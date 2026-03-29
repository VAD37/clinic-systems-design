/**
 * shared/db/workflows.ts — Type-safe helpers for patient_workflows table.
 *
 * Called by:
 *   services/workflows/     (advance/fail stages, read pending rows)
 *   services/scheduler/     (createWorkflow when new prescription detected)
 *
 * Never import from services/ — this is a shared library.
 */

import { query } from "../../db/client";
import { v7 as uuidv7 } from "uuid";
import type { PatientWorkflow } from "../schema";

// ── WorkflowWithClient — join result used by stage runners ────────────────────

export type WorkflowWithClient = PatientWorkflow & {
  client_phone_normalized: string | null;
  client_zalo_contact_id:  number | null;
  client_full_name:        string | null;
};

// ── Create ────────────────────────────────────────────────────────────────────

export async function createWorkflow(opts: {
  clientId:    string;
  workflow:    string;
  stage:       string;
  scheduledAt?: Date | null;
  metadata?:   Record<string, unknown>;
}): Promise<string> {
  const id = uuidv7();
  await query(
    `INSERT INTO patient_workflows
       (id, patient_id, workflow, stage, status, scheduled_at, metadata)
     VALUES ($1, $2, $3, $4, 'pending', $5, $6)`,
    [
      id,
      opts.clientId,
      opts.workflow,
      opts.stage,
      opts.scheduledAt ?? null,
      JSON.stringify(opts.metadata ?? {}),
    ],
  );
  return id;
}

// ── Status transitions ────────────────────────────────────────────────────────

export async function markRunning(id: string): Promise<void> {
  await query(
    `UPDATE patient_workflows SET status = 'running', updated_at = NOW() WHERE id = $1`,
    [id],
  );
}

export async function advanceStage(
  id:          string,
  nextStage:   string,
  scheduledAt: Date | null                = null,
  metadata:    Record<string, unknown>   = {},
): Promise<void> {
  await query(
    `UPDATE patient_workflows SET
       stage        = $2,
       status       = 'pending',
       scheduled_at = $3,
       metadata     = $4,
       updated_at   = NOW()
     WHERE id = $1`,
    [id, nextStage, scheduledAt, JSON.stringify(metadata)],
  );
}

export async function completeWorkflow(
  id:       string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await query(
    `UPDATE patient_workflows SET
       status     = 'done',
       metadata   = $2,
       updated_at = NOW()
     WHERE id = $1`,
    [id, JSON.stringify(metadata)],
  );
}

export async function failStage(id: string, error: string): Promise<void> {
  await query(
    `UPDATE patient_workflows SET
       status     = 'failed',
       metadata   = jsonb_set(COALESCE(metadata, '{}'), '{error}', to_jsonb($2::text)),
       updated_at = NOW()
     WHERE id = $1`,
    [id, error],
  );
}

// ── Query ─────────────────────────────────────────────────────────────────────

export async function getPendingWorkflows(
  workflow: string,
  limit    = 50,
): Promise<WorkflowWithClient[]> {
  const res = await query<WorkflowWithClient>(
    `SELECT
       pw.*,
       c.phone_normalized   AS client_phone_normalized,
       c.zalo_contact_id    AS client_zalo_contact_id,
       c.full_name          AS client_full_name
     FROM patient_workflows pw
     JOIN clients c ON c.id = pw.patient_id
     WHERE pw.workflow    = $1
       AND pw.status      = 'pending'
       AND (pw.scheduled_at IS NULL OR pw.scheduled_at <= NOW())
     ORDER BY pw.scheduled_at ASC NULLS FIRST
     LIMIT $2`,
    [workflow, limit],
  );
  return res.rows;
}

/** Update clients.tags to reflect current patient_workflows state (idempotent). */
export async function refreshClientTags(clientId: string): Promise<void> {
  await query(
    `UPDATE clients SET
       tags       = ARRAY(
         SELECT CONCAT(workflow, '_', stage, '_', status)
           FROM patient_workflows
          WHERE patient_id = $1
            AND status IN ('pending', 'running', 'paused')
       ),
       updated_at = NOW()
     WHERE id = $1`,
    [clientId],
  );
}
