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

const SVC = "sync-clients";

// ── DB queries ────────────────────────────────────────────────────────────────

async function syncOnePatient(p: VietmisPatient): Promise<void> {
  const result = await query(
    `INSERT INTO clients
       (id, patient_code, full_name, phone_normalized, tags, agent_notes)
     VALUES ($1,$2,$3,$4,'{}',NULL)
     ON CONFLICT (patient_code) DO UPDATE SET
       full_name        = EXCLUDED.full_name,
       phone_normalized = EXCLUDED.phone_normalized,
       updated_at       = NOW()
     RETURNING id`,
    [uuidv7(), p.patient_code, p.full_name, p.phone_normalized],
  );
  const clientId = result.rows[0].id as string;

  // Link vietmis_patients.client_id if not yet set (idempotent)
  await query(
    `UPDATE vietmis_patients SET client_id = $1
      WHERE id = $2 AND client_id IS NULL`,
    [clientId, p.id],
  );
}

// ── Public API ────────────────────────────────────────────────────────────────

export interface SyncSummary {
  total:  number;
  synced: number;
  failed: number;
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
