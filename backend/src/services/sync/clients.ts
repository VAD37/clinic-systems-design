/**
 * sync/clients.ts — Transform vietmis_patients → clients table.
 *
 * Reads all rows from vietmis_patients, maps demographics to the clients schema,
 * and upserts using vietmis_patient_id as the conflict key.
 *
 * IMPORTANT: tags and agent_notes are NEVER touched by this sync.
 * They are managed by the cron/zalo operation system.
 *
 * Called by:
 *   - cron heavy job: after crawlerRefreshPatientsForDays() completes
 *   - cron light job: syncSingleClient() for targeted per-patient refresh
 */

import { v7 as uuidv7 } from "uuid";
import { query } from "../../db/client";
import { logger } from "../../shared/logger";
import type { VietmisPatient, ClientInsert } from "../../shared/schema";

const SVC = "sync-clients";

// ── Parsing helpers ───────────────────────────────────────────────────────────

/** "1996 (30T)" → 1996  |  "2003" → 2003  |  null/unparseable → null */
function parseBirthYear(ageBirthRaw: string | null): number | null {
  if (!ageBirthRaw) return null;
  const m = ageBirthRaw.match(/\b(19|20)\d{2}\b/);
  if (!m) return null;
  const year = Number.parseInt(m[0], 10);
  return year >= 1900 && year <= 2100 ? year : null;
}

/** "Nam" → "male"  |  "Nữ" → "female"  |  else → "unknown" */
function mapGender(genderRaw: string | null): "male" | "female" | "unknown" {
  if (!genderRaw) return "unknown";
  const g = genderRaw.trim().toLowerCase();
  if (g === "nam") return "male";
  if (g === "nữ" || g === "nu") return "female";
  return "unknown";
}

// ── Transform ─────────────────────────────────────────────────────────────────

function toClientInsert(
  p: VietmisPatient,
  latestPrescCode: string | null,
  nextAppointmentUnix: number | null,
): ClientInsert {
  return {
    id:                       uuidv7(),   // always generate; ON CONFLICT path ignores this value
    vietmis_patient_id:       p.id,
    zalo_contact_id:          null,
    full_name:                p.full_name || null,
    birth_year:               parseBirthYear(p.age_birth_raw),
    gender:                   mapGender(p.gender_raw),
    phone_normalized:         p.phone_normalized,
    address:                  p.address,
    job:                      p.job,
    profile_image_url:        p.image_url,
    latest_prescription_code: latestPrescCode,
    next_appointment:         nextAppointmentUnix ? new Date(nextAppointmentUnix * 1000) : null,
    tags:                     [],         // preserved on conflict — only used for new rows
    agent_notes:              null,       // preserved on conflict — only used for new rows
  };
}

// ── DB queries ────────────────────────────────────────────────────────────────

/** Batch-fetch latest prescription code per patient_code */
async function fetchLatestPrescCodes(): Promise<Map<string, string>> {
  const res = await query<{ patient_code: string; prescription_code: string }>(
    `SELECT DISTINCT ON (patient_code)
       patient_code, prescription_code
     FROM vietmis_prescriptions
     ORDER BY patient_code, created_at_unix DESC NULLS LAST`,
  );
  return new Map(res.rows.map((r) => [r.patient_code, r.prescription_code]));
}

/** Batch-fetch next appointment unix timestamp per patient_code (future dates only) */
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

/** Upsert one client row. Preserves tags and agent_notes for existing rows. */
async function upsertClient(c: ClientInsert): Promise<void> {
  await query(
    `INSERT INTO clients
       (id, vietmis_patient_id, zalo_contact_id, full_name, birth_year, gender,
        phone_normalized, address, job, profile_image_url,
        latest_prescription_code, next_appointment, tags, agent_notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (vietmis_patient_id) WHERE vietmis_patient_id IS NOT NULL
     DO UPDATE SET
       full_name                = EXCLUDED.full_name,
       birth_year               = EXCLUDED.birth_year,
       gender                   = EXCLUDED.gender,
       phone_normalized         = EXCLUDED.phone_normalized,
       address                  = EXCLUDED.address,
       job                      = EXCLUDED.job,
       profile_image_url        = EXCLUDED.profile_image_url,
       latest_prescription_code = EXCLUDED.latest_prescription_code,
       next_appointment         = EXCLUDED.next_appointment,
       updated_at               = NOW()
     -- tags and agent_notes are intentionally NOT updated here`,
    [
      c.id, c.vietmis_patient_id, c.zalo_contact_id, c.full_name,
      c.birth_year, c.gender, c.phone_normalized, c.address, c.job,
      c.profile_image_url, c.latest_prescription_code,
      c.next_appointment,
      c.tags, c.agent_notes,
    ],
  );
}

// ── Public API ────────────────────────────────────────────────────────────────

export interface SyncSummary {
  total:   number;
  upserted: number;
  failed:  number;
}

/** Full sync: all vietmis_patients → clients. Called after heavy crawl. */
export async function syncClientsFromVietmis(): Promise<SyncSummary> {
  logger.info(SVC, "Starting full client sync from vietmis_patients");

  const [patients, latestPresc, nextAppt] = await Promise.all([
    query<VietmisPatient>("SELECT * FROM vietmis_patients ORDER BY id"),
    fetchLatestPrescCodes(),
    fetchNextAppointments(),
  ]);

  let upserted = 0;
  let failed   = 0;

  for (const p of patients.rows) {
    try {
      const latestCode = latestPresc.get(p.patient_code) ?? null;
      const nextUnix   = nextAppt.get(p.patient_code) ?? null;
      await upsertClient(toClientInsert(p, latestCode, nextUnix));
      upserted++;
    } catch (err) {
      failed++;
      logger.error(SVC, `Failed to sync patient ${p.patient_code}`, { err: String(err) });
    }
  }

  const summary: SyncSummary = { total: patients.rows.length, upserted, failed };
  logger.info(SVC, "Full sync complete", summary);
  return summary;
}

/**
 * Targeted sync: re-sync a single patient by vietmis_patients.id.
 * Called by the light job after detecting new activity for a specific patient.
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

  await upsertClient(
    toClientInsert(
      p,
      prescRes.rows[0]?.prescription_code ?? null,
      apptRes.rows[0]?.next_exam_date ?? null,
    ),
  );
  logger.info(SVC, `Synced single client: ${p.patient_code} (id=${vietmisPatientId})`);
}
