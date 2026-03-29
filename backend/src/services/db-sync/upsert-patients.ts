/**
 * upsert-patients.ts — DB write operations for patient data.
 *
 * Import order guarantee:
 *   1. upsertClientFromProfile()  → clients row first (ON CONFLICT patient_code)
 *   2. upsertVietmisPatient()     → vietmis_patients with client_id already set
 *   3. upsertPatientFile() × N    → files, FK populated via UPDATE WHERE IS NULL
 *
 * tags and agent_notes are NEVER touched here. They are managed by workflows/zalo.
 */

import { v7 as uuidv7 } from "uuid";
import { query } from "../../db/client";
import { parseBirthYear, mapGender } from "../../shared/vietmis-utils";
import type {
  CrawlerPatientProfile,
  VietmisPatientFileInsert,
} from "../../shared/schema";

// ── Clients ────────────────────────────────────────────────────────────────────

/**
 * Create or update the clients row for this patient.
 * Uses ON CONFLICT (patient_code) — safe to call multiple times, always returns the same UUID.
 * NEVER overwrites tags or agent_notes.
 * Returns the client UUID.
 */
export async function upsertClientFromProfile(
  profile: CrawlerPatientProfile,
  opts: { latestPrescCode?: string | null; nextAppointmentUnix?: number | null } = {},
): Promise<string> {
  const birthYear = parseBirthYear(profile.ageBirthRaw);
  const gender    = mapGender(profile.genderRaw);
  const nextAppt  = opts.nextAppointmentUnix
    ? new Date(opts.nextAppointmentUnix * 1000)
    : null;

  const result = await query(
    `INSERT INTO clients
       (id, patient_code, full_name, birth_year, gender,
        phone_normalized, address, job, profile_image_url,
        latest_prescription_code, next_appointment, tags, agent_notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9,$10,'{}',NULL)
     ON CONFLICT (patient_code) DO UPDATE SET
       full_name                = EXCLUDED.full_name,
       birth_year               = EXCLUDED.birth_year,
       gender                   = EXCLUDED.gender,
       phone_normalized         = EXCLUDED.phone_normalized,
       address                  = EXCLUDED.address,
       job                      = EXCLUDED.job,
       latest_prescription_code = COALESCE(EXCLUDED.latest_prescription_code,
                                           clients.latest_prescription_code),
       next_appointment         = COALESCE(EXCLUDED.next_appointment,
                                           clients.next_appointment),
       updated_at               = NOW()
     RETURNING id`,
    [
      uuidv7(),
      profile.patientCode,
      profile.name,
      birthYear,
      gender,
      profile.phoneNormalized,
      profile.address ?? null,
      profile.job ?? null,
      opts.latestPrescCode ?? null,
      nextAppt,
    ],
  );
  return result.rows[0].id as string;
}

// ── Vietmis Patients ───────────────────────────────────────────────────────────

/**
 * Upsert raw patient data into vietmis_patients.
 * client_id is passed in (never null) — upsertClientFromProfile() must be called first.
 * Returns the vietmis_patients.id (BIGINT) for FK population in files/prescriptions.
 */
export async function upsertVietmisPatient(
  profile: CrawlerPatientProfile,
  clientId: string,
  imageUrl: string | null,
  minioKey: string | null,
): Promise<number> {
  const gender = mapGender(profile.genderRaw);
  const result = await query(
    `INSERT INTO vietmis_patients
       (patient_code, client_id, full_name, age_birth_raw, gender_raw, gender,
        phone_raw, phone_normalized, address, job, notes,
        image_url, image_minio_key, created_date_raw, last_exam_date_raw,
        raw_data, first_synced_at, last_synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW(),NOW())
     ON CONFLICT (patient_code) DO UPDATE SET
       client_id        = COALESCE(vietmis_patients.client_id, EXCLUDED.client_id),
       full_name        = EXCLUDED.full_name,
       age_birth_raw    = EXCLUDED.age_birth_raw,
       gender_raw       = EXCLUDED.gender_raw,
       gender           = EXCLUDED.gender,
       phone_raw        = EXCLUDED.phone_raw,
       phone_normalized = EXCLUDED.phone_normalized,
       address          = EXCLUDED.address,
       job              = EXCLUDED.job,
       notes            = EXCLUDED.notes,
       image_url        = COALESCE(EXCLUDED.image_url, vietmis_patients.image_url),
       image_minio_key  = COALESCE(EXCLUDED.image_minio_key, vietmis_patients.image_minio_key),
       created_date_raw = EXCLUDED.created_date_raw,
       last_exam_date_raw = EXCLUDED.last_exam_date_raw,
       raw_data         = EXCLUDED.raw_data,
       last_synced_at   = NOW()
     RETURNING id`,
    [
      profile.patientCode,
      clientId,
      profile.name,
      profile.ageBirthRaw,
      profile.genderRaw,
      gender,
      profile.phoneRaw,
      profile.phoneNormalized,
      profile.address ?? null,
      profile.job ?? null,
      profile.notes ?? null,
      imageUrl,
      minioKey,
      profile.createdDateRaw ?? null,
      profile.lastExamDateRaw ?? null,
      profile as unknown,
    ],
  );
  return result.rows[0].id as number;
}

// ── Patient Files ──────────────────────────────────────────────────────────────

/** Upsert one patient file row. Populates vietmis_patient_id FK via UPDATE WHERE IS NULL. */
export async function upsertPatientFile(f: VietmisPatientFileInsert): Promise<void> {
  await query(
    `INSERT INTO vietmis_patient_files
       (patient_code, file_date_raw, title, file_group, note, file_type,
        minio_key, file_url, upload_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (patient_code, title, file_date_raw) DO UPDATE SET
       minio_key     = COALESCE(EXCLUDED.minio_key, vietmis_patient_files.minio_key),
       file_url      = COALESCE(EXCLUDED.file_url, vietmis_patient_files.file_url),
       upload_status = EXCLUDED.upload_status,
       last_synced_at = NOW()`,
    [
      f.patient_code, f.file_date_raw, f.title, f.file_group,
      f.note, f.file_type, f.minio_key, f.file_url, f.upload_status,
    ],
  );
  // Populate FK (idempotent: only fills NULL rows)
  await query(
    `UPDATE vietmis_patient_files pf
        SET vietmis_patient_id = vp.id
       FROM vietmis_patients vp
      WHERE pf.patient_code = vp.patient_code
        AND pf.vietmis_patient_id IS NULL`,
    [],
  );
}
