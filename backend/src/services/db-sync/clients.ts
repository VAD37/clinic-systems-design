/**
 * sync/clients.ts — Sync vietmis_patients → clients table.
 *
 * FK direction: vietmis_patients.client_id → clients.id
 * Client rows are created by crawler/single.ts on first import via upsertClientFromProfile.
 * This module refreshes full_name + phone_normalized on existing clients and creates
 * clients for any vietmis_patients rows that were imported without one.
 *
 * IMPORTANT: tags and agent_notes are NEVER touched by this sync.
 * They are managed by the cron/zalo operation system (patient_workflows).
 *
 * Called by:
 *   - cron sync-patients job: after the daily patient mismatch refresh completes
 *   - targeted repair flows that need to refresh one client from vietmis_patients
 */

import { v7 as uuidv7 } from "uuid";
import { query } from "../../db/client";
import { logger } from "../../shared/logger";
import type { VietmisPatient } from "../../shared/schema";
import { getPatientFreshnessSnapshot } from "./upsert-patients";

const SVC = "sync-clients";

const PRESCRIPTION_EXAM_AT_SQL = `
  COALESCE(
    p.created_at,
    CASE
      WHEN NULLIF(p.created_date_raw, '') IS NULL THEN NULL
      WHEN NULLIF(p.created_date_raw, '') ~ '^\\d{1,2}/\\d{1,2}/\\d{4}\\s+\\d{2}:\\d{2}$'
      THEN to_timestamp(NULLIF(p.created_date_raw, ''), 'DD/MM/YYYY HH24:MI')
      WHEN NULLIF(p.created_date_raw, '') ~ '^\\d{1,2}/\\d{1,2}/\\d{4}$'
      THEN to_timestamp(NULLIF(p.created_date_raw, ''), 'DD/MM/YYYY')
      ELSE NULL
    END
  )
`;

// ── DB queries ────────────────────────────────────────────────────────────────

async function syncOnePatient(p: VietmisPatient): Promise<void> {
  const snapshot = await getPatientFreshnessSnapshot(p.patient_code);
  const lastDiagnosis = snapshot?.lastDiagnosisRaw ?? null;

  const result = await query(
    `INSERT INTO clients
       (id, patient_code, full_name, phone_normalized,
        last_examination_date, next_examination_date, last_diagnosis,
        tags, agent_notes)
     VALUES (
       $1,$2,$3,$4,
       (SELECT ranked.exam_at
          FROM (
            SELECT ${PRESCRIPTION_EXAM_AT_SQL} AS exam_at, p.id
              FROM vietmis_prescriptions p
             WHERE p.patient_code = $2
          ) ranked
         ORDER BY ranked.exam_at DESC NULLS LAST, ranked.id DESC
         LIMIT 1),
       (SELECT MAX(next_exam_date_at)
          FROM vietmis_prescriptions
         WHERE patient_code = $2),
       $5,
       '{}',NULL
     )
     ON CONFLICT (patient_code) DO UPDATE SET
       full_name        = EXCLUDED.full_name,
       phone_normalized = EXCLUDED.phone_normalized,
       last_examination_date = EXCLUDED.last_examination_date,
       next_examination_date = EXCLUDED.next_examination_date,
       last_diagnosis   = EXCLUDED.last_diagnosis,
       updated_at       = NOW()
     RETURNING id`,
    [uuidv7(), p.patient_code, p.full_name, p.phone_normalized, lastDiagnosis],
  );
  const clientId = result.rows[0].id as string;

  // Re-link by authoritative patient_code mapping.
  // This repairs stale non-null client_id values after accidental client-row deletion/recreate.
  await query(
    `UPDATE vietmis_patients SET client_id = $1
      WHERE id = $2
        AND (client_id IS NULL OR client_id <> $1)`,
    [clientId, p.id],
  );
}

// ── Public API ────────────────────────────────────────────────────────────────

export interface SyncSummary {
  total:  number;
  synced: number;
  failed: number;
}

export interface ClientExamDateReconcileSummary {
  recalculated: number;
  nulled: number;
}

/**
 * Refresh sortable exam timestamps on clients from vietmis_prescriptions.
 * last_examination_date: latest created_at_unix converted to YYYY-MM-DD.
 * next_examination_date: highest next_exam_date converted to YYYY-MM-DD.
 */
export async function refreshClientExamDatesByPatientCode(patientCode: string): Promise<void> {
  const snapshot = await getPatientFreshnessSnapshot(patientCode);
  const lastDiagnosis = snapshot?.lastDiagnosisRaw ?? null;

  await query(
    `UPDATE clients c
        SET last_examination_date = src.last_examination_date,
            next_examination_date = src.next_examination_date,
            last_diagnosis = $2,
            updated_at = NOW()
       FROM (
         SELECT
           $1::text AS patient_code,
           (
             SELECT ranked.exam_at
               FROM (
                 SELECT ${PRESCRIPTION_EXAM_AT_SQL} AS exam_at, p.id
                   FROM vietmis_prescriptions p
                  WHERE p.patient_code = $1
               ) ranked
              ORDER BY ranked.exam_at DESC NULLS LAST, ranked.id DESC
              LIMIT 1
           ) AS last_examination_date,
           (
             SELECT MAX(next_exam_date_at)
               FROM vietmis_prescriptions
              WHERE patient_code = $1
           ) AS next_examination_date
       ) src
      WHERE c.patient_code = src.patient_code`,
    [patientCode, lastDiagnosis],
  );
}

/**
 * Recompute exam dates for ALL clients from vietmis_prescriptions only.
 *
 * This is a pure data-consistency pass: no crawler calls and no workflow/event writes.
 * It only updates clients.last_examination_date + clients.next_examination_date.
 */
export async function refreshAllClientExamDates(): Promise<ClientExamDateReconcileSummary> {
  const recalcRes = await query(
    `WITH ranked AS (
       SELECT
         p.patient_code,
         ${PRESCRIPTION_EXAM_AT_SQL} AS exam_at,
         p.id,
         MAX(p.next_exam_date_at) OVER (PARTITION BY p.patient_code) AS next_exam_date,
         ROW_NUMBER() OVER (
           PARTITION BY p.patient_code
           ORDER BY ${PRESCRIPTION_EXAM_AT_SQL} DESC NULLS LAST, p.id DESC
         ) AS rn
       FROM vietmis_prescriptions p
     ),
     latest AS (
       SELECT
         patient_code,
         exam_at AS last_examination_date,
         next_exam_date AS next_examination_date
       FROM ranked
       WHERE rn = 1
     )
     UPDATE clients c
        SET last_examination_date = latest.last_examination_date,
            next_examination_date = latest.next_examination_date,
            updated_at = NOW()
       FROM latest
      WHERE c.patient_code = latest.patient_code
        AND (
          c.last_examination_date IS DISTINCT FROM latest.last_examination_date
          OR c.next_examination_date IS DISTINCT FROM latest.next_examination_date
        )`,
    [],
  );

  const nullRes = await query(
    `UPDATE clients c
        SET last_examination_date = NULL,
            next_examination_date = NULL,
            updated_at = NOW()
      WHERE c.patient_code IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM vietmis_prescriptions p
          WHERE p.patient_code = c.patient_code
        )
        AND (
          c.last_examination_date IS NOT NULL
          OR c.next_examination_date IS NOT NULL
        )`,
    [],
  );

  const summary: ClientExamDateReconcileSummary = {
    recalculated: recalcRes.rowCount ?? 0,
    nulled: nullRes.rowCount ?? 0,
  };
  logger.info(SVC, "Client exam-date reconciliation complete", summary);
  return summary;
}

/** Full sync: all vietmis_patients → clients. Called after heavy crawl. */
export async function syncClientsFromVietmis(): Promise<SyncSummary> {
  logger.info(SVC, "Starting full client sync from vietmis_patients");

  const patients = await query<VietmisPatient>(
    "SELECT * FROM vietmis_patients ORDER BY id",
  );

  let synced = 0;
  let failed = 0;

  for (const p of patients.rows) {
    try {
      await syncOnePatient(p);
      synced++;
    } catch (err) {
      failed++;
      logger.error(SVC, `Failed to sync patient ${p.patient_code}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const summary: SyncSummary = { total: patients.rows.length, synced, failed };
  logger.info(SVC, "Full sync complete", summary);
  return summary;
}

/**
 * Targeted sync: re-sync a single patient by vietmis_patients.id.
 * Useful for one-off repair flows after a patient row has already been imported.
 */
export async function syncSingleClient(vietmisPatientId: number): Promise<void> {
  const res = await query<VietmisPatient>(
    "SELECT * FROM vietmis_patients WHERE id = $1",
    [vietmisPatientId],
  );
  const p = res.rows[0];
  if (!p) {
    logger.warn(SVC, `vietmis_patients.id=${vietmisPatientId} not found — skipping sync`);
    return;
  }

  await syncOnePatient(p);
  logger.info(SVC, `Synced single client: ${p.patient_code} (id=${vietmisPatientId})`);
}
