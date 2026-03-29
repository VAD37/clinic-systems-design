/**
 * sync/clients.ts — Sync vietmis_patients → clients table.
 *
 * FK direction (v0.5.0): vietmis_patients.client_id → clients.id
 * Client rows are created by migrate-patients.ts on first import.
 * This module refreshes demographics on existing clients and creates
 * clients for any vietmis_patients rows that were imported without one.
 *
 * IMPORTANT: tags and agent_notes are NEVER touched by this sync.
 * They are managed by the cron/zalo operation system (patient_workflows).
 *
 * Called by:
 *   - cron sync-patients job: after crawlerRefreshPatientsForDays() completes
 *   - cron poll-new-patients job: syncSingleClient() for targeted per-patient refresh
 */

import { v7 as uuidv7 } from "uuid";
import { query } from "../../db/client";
import { logger } from "../../shared/logger";
import type { VietmisPatient } from "../../shared/schema";

const SVC = "sync-clients";

// ── Parsing helpers (exported for unit tests) ─────────────────────────────────

/** Extract 4-digit year from age_birth_raw. No range validation — raw data as-is. */
export function parseBirthYear(ageBirthRaw: string | null): number | null {
  if (!ageBirthRaw) return null;
  const m = ageBirthRaw.match(/\b\d{4}\b/);
  return m ? Number.parseInt(m[0], 10) : null;
}

/** "Nam" → "male"  |  "Nữ"/"nu" → "female"  |  else → "unknown" */
export function mapGender(genderRaw: string | null): "male" | "female" | "unknown" {
  if (!genderRaw) return "unknown";
  const g = genderRaw.trim().toLowerCase();
  if (g === "nam") return "male";
  if (g === "nữ" || g === "nu") return "female";
  return "unknown";
}

// ── DB queries ────────────────────────────────────────────────────────────────

/** Latest prescription code per patient_code */
async function fetchLatestPrescCodes(): Promise<Map<string, string>> {
  const res = await query<{ patient_code: string; prescription_code: string }>(
    `SELECT DISTINCT ON (patient_code)
       patient_code, prescription_code
     FROM vietmis_prescriptions
     ORDER BY patient_code, created_at_unix DESC NULLS LAST`,
  );
  return new Map(res.rows.map((r) => [r.patient_code, r.prescription_code]));
}

/** Next future appointment unix timestamp per patient_code */
async function fetchNextAppointments(): Promise<Map<string, number>> {
  const nowUnix = Math.floor(Date.now() / 1000);
  const res = await query<{ patient_code: string; next_exam_date: number }>(
    `SELECT DISTINCT ON (patient_code)
       patient_code, next_exam_date
     FROM vietmis_prescriptions
     WHERE next_exam_date > $1
     ORDER BY patient_code, next_exam_date ASC`,
    [nowUnix],
  );
  return new Map(res.rows.map((r) => [r.patient_code, r.next_exam_date]));
}

/**
 * Ensure a client row exists for this vietmis_patient.
 * - If client_id is set on vietmis_patients → UPDATE demographics on that client.
 * - If client_id is NULL → INSERT a new client, then link via UPDATE vietmis_patients.
 * Preserves tags and agent_notes on UPDATE.
 */
async function syncOnePatient(
  p: VietmisPatient,
  latestPrescCode: string | null,
  nextAppointmentUnix: number | null,
): Promise<void> {
  const birthYear  = parseBirthYear(p.age_birth_raw);
  const gender     = mapGender(p.gender_raw);
  const nextDate   = nextAppointmentUnix ? new Date(nextAppointmentUnix * 1000) : null;

  if (p.client_id) {
    // Update existing client — preserve tags and agent_notes
    await query(
      `UPDATE clients SET
         full_name                = $1,
         birth_year               = $2,
         gender                   = $3,
         phone_normalized         = $4,
         address                  = $5,
         job                      = $6,
         profile_image_url        = $7,
         latest_prescription_code = $8,
         next_appointment         = $9,
         updated_at               = NOW()
       WHERE id = $10`,
      [
        p.full_name || null, birthYear, gender,
        p.phone_normalized, p.address, p.job,
        p.image_url, latestPrescCode, nextDate,
        p.client_id,
      ],
    );
  } else {
    // Create new client and link back to vietmis_patients
    const clientId = uuidv7();
    await query(
      `INSERT INTO clients
         (id, zalo_contact_id, full_name, birth_year, gender,
          phone_normalized, address, job, profile_image_url,
          latest_prescription_code, next_appointment, tags, agent_notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'{}',NULL)`,
      [
        clientId, null, p.full_name || null, birthYear, gender,
        p.phone_normalized, p.address, p.job,
        p.image_url, latestPrescCode, nextDate,
      ],
    );
    await query(
      "UPDATE vietmis_patients SET client_id = $1 WHERE id = $2",
      [clientId, p.id],
    );
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

export interface SyncSummary {
  total:    number;
  synced:   number;
  failed:   number;
}

/** Full sync: all vietmis_patients → clients. Called after heavy crawl. */
export async function syncClientsFromVietmis(): Promise<SyncSummary> {
  logger.info(SVC, "Starting full client sync from vietmis_patients");

  const [patients, latestPresc, nextAppt] = await Promise.all([
    query<VietmisPatient>("SELECT * FROM vietmis_patients ORDER BY id"),
    fetchLatestPrescCodes(),
    fetchNextAppointments(),
  ]);

  let synced = 0;
  let failed = 0;

  for (const p of patients.rows) {
    try {
      await syncOnePatient(
        p,
        latestPresc.get(p.patient_code) ?? null,
        nextAppt.get(p.patient_code) ?? null,
      );
      synced++;
    } catch (err) {
      failed++;
      logger.error(SVC, `Failed to sync patient ${p.patient_code}`, { err: String(err) });
    }
  }

  const summary: SyncSummary = { total: patients.rows.length, synced, failed };
  logger.info(SVC, "Full sync complete", summary);
  return summary;
}

/**
 * Targeted sync: re-sync a single patient by vietmis_patients.id.
 * Called by the poll-new-patients job after detecting activity for a specific patient.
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

  const [prescRes, apptRes] = await Promise.all([
    query<{ prescription_code: string }>(
      `SELECT prescription_code FROM vietmis_prescriptions
       WHERE patient_code = $1
       ORDER BY created_at_unix DESC NULLS LAST LIMIT 1`,
      [p.patient_code],
    ),
    query<{ next_exam_date: number }>(
      `SELECT next_exam_date FROM vietmis_prescriptions
       WHERE patient_code = $1 AND next_exam_date > $2
       ORDER BY next_exam_date ASC LIMIT 1`,
      [p.patient_code, Math.floor(Date.now() / 1000)],
    ),
  ]);

  await syncOnePatient(
    p,
    prescRes.rows[0]?.prescription_code ?? null,
    apptRes.rows[0]?.next_exam_date ?? null,
  );
  logger.info(SVC, `Synced single client: ${p.patient_code} (id=${vietmisPatientId})`);
}
