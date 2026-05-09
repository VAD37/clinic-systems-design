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
import { mapGender } from "../../shared/vietmis-utils";
import type {
  CrawlerPatientProfile,
  PatientFreshnessSnapshot,
  VietmisPatientFileInsert,
} from "../../shared/schema";

// ── Clients ────────────────────────────────────────────────────────────────────

/**
 * Create or update the clients row for this patient.
 * Uses ON CONFLICT (patient_code) — safe to call multiple times, always returns the same UUID.
 * Only writes: id, patient_code, full_name, phone_normalized.
 * NEVER overwrites tags or agent_notes.
 * Returns the client UUID.
 */
export async function upsertClientFromProfile(
  profile: CrawlerPatientProfile,
): Promise<string> {
  const result = await query(
    `INSERT INTO clients
       (id, patient_code, full_name, phone_normalized, tags, agent_notes)
     VALUES ($1,$2,$3,$4,'{}',NULL)
     ON CONFLICT (patient_code) DO UPDATE SET
       full_name        = EXCLUDED.full_name,
       -- F1: never overwrite a known-good phone with NULL or empty string.
       -- normalizePhone returns null for any non-VN-mobile shape, so a single
       -- garbled scrape would otherwise permanently silence the patient.
       phone_normalized = COALESCE(NULLIF(EXCLUDED.phone_normalized, ''), clients.phone_normalized),
       updated_at       = NOW()
     RETURNING id`,
    [
      uuidv7(),
      profile.patientCode,
      profile.name,
      profile.phoneNormalized,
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
): Promise<number> {
  const gender = mapGender(profile.genderRaw);
  const result = await query(
    `INSERT INTO vietmis_patients
       (patient_code, client_id, full_name, age_birth_raw, gender_raw, gender,
        phone_raw, phone_normalized, address, job, notes,
        image_url_vietmis, created_date_raw, last_exam_date_raw,
        raw_data, first_synced_at, last_synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,NOW(),NOW())
     ON CONFLICT (patient_code) DO UPDATE SET
       client_id          = COALESCE(vietmis_patients.client_id, EXCLUDED.client_id),
       full_name          = EXCLUDED.full_name,
       age_birth_raw      = EXCLUDED.age_birth_raw,
       gender_raw         = EXCLUDED.gender_raw,
       gender             = EXCLUDED.gender,
       phone_raw          = EXCLUDED.phone_raw,
       -- F1: COALESCE guard — see upsertClientFromProfile above.
       phone_normalized   = COALESCE(NULLIF(EXCLUDED.phone_normalized, ''), vietmis_patients.phone_normalized),
       address            = EXCLUDED.address,
       job                = EXCLUDED.job,
       notes              = EXCLUDED.notes,
       image_url_vietmis  = EXCLUDED.image_url_vietmis,
       created_date_raw   = COALESCE(NULLIF(EXCLUDED.created_date_raw, ''), vietmis_patients.created_date_raw),
       last_exam_date_raw = COALESCE(NULLIF(EXCLUDED.last_exam_date_raw, ''), vietmis_patients.last_exam_date_raw),
       raw_data           = EXCLUDED.raw_data,
       last_synced_at     = NOW()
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
      profile.imageUrl || null,
      profile.createdDateRaw ?? null,
      profile.lastExamDateRaw ?? null,
      profile as unknown,
    ],
  );
  return result.rows[0].id as number;
}

/**
 * True when vietmis_patients has a valid linked client row for this patient_code,
 * and both rows agree on the same patient_code business key.
 */
export async function hasHealthyPatientClientLink(
  patientCode: string,
): Promise<boolean> {
  const res = await query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM vietmis_patients vp
       JOIN clients c ON c.id = vp.client_id
       WHERE vp.patient_code = $1
         AND c.patient_code = vp.patient_code
     ) AS ok`,
    [patientCode],
  );
  return res.rows[0]?.ok === true;
}

/**
 * Force-correct the vietmis_patients.client_id link for a patient_code.
 * Safe to call repeatedly; updates only when current link is missing or inconsistent.
 */
export async function forcePatientClientLink(
  patientCode: string,
  clientId: string,
): Promise<void> {
  await query(
    `UPDATE vietmis_patients vp
        SET client_id = $2,
            last_synced_at = NOW()
      WHERE vp.patient_code = $1
        AND (
          vp.client_id IS NULL
          OR vp.client_id <> $2
          OR NOT EXISTS (
            SELECT 1
            FROM clients c
            WHERE c.id = vp.client_id
              AND c.patient_code = vp.patient_code
          )
        )`,
    [patientCode, clientId],
  );
}

/**
 * Write NocoDB attachment JSON to clients.profile_photo.
 * attachmentJson is the raw array returned by NocoDB's /storage/upload API,
 * already serialised as a JSON string.
 * Skips the write if profile_photo already contains the same value.
 */
export async function updateClientProfilePhoto(
  clientId: string,
  attachmentJson: string,
): Promise<void> {
  await query(
    `UPDATE clients
        SET profile_photo = $2, updated_at = NOW()
      WHERE id = $1
        AND (profile_photo IS DISTINCT FROM $2)`,
    [clientId, attachmentJson],
  );
}

/** Update MinIO image fields after a successful upload. */
export async function updatePatientImage(
  patientCode: string,
  imageUrl: string,
  minioKey: string,
): Promise<void> {
  await query(
    `UPDATE vietmis_patients
        SET image_url = $2, image_minio_key = $3, last_synced_at = NOW()
      WHERE patient_code = $1`,
    [patientCode, imageUrl, minioKey],
  );
}

/** Return image change-detection data for one patient. */
export async function getPatientImageInfo(patientCode: string): Promise<{
  image_url_vietmis: string | null;
  image_minio_key:   string | null;
  profile_photo:     string | null;
} | null> {
  const res = await query<{ image_url_vietmis: string | null; image_minio_key: string | null; profile_photo: string | null }>(
    `SELECT vp.image_url_vietmis, vp.image_minio_key, c.profile_photo
       FROM vietmis_patients vp
       LEFT JOIN clients c ON c.id = vp.client_id
      WHERE vp.patient_code = $1`,
    [patientCode],
  );
  return res.rows[0] ?? null;
}

/** Return source_url → minio_key map for all files of one patient. */
export async function getPatientFileSourceUrls(patientCode: string): Promise<
  Array<{ title: string | null; file_date_raw: string | null; source_url: string | null; minio_key: string | null }>
> {
  const res = await query<{ title: string | null; file_date_raw: string | null; source_url: string | null; minio_key: string | null }>(
    `SELECT title, file_date_raw, source_url, minio_key
       FROM vietmis_patient_files WHERE patient_code = $1`,
    [patientCode],
  );
  return res.rows;
}

/** Return the highest patient_code in the DB (for refresh early-stop logic). Returns "" if table is empty. */
export async function getMaxPatientCode(): Promise<string> {
  const res = await query<{ max: string | null }>(
    `SELECT MAX(patient_code) AS max FROM vietmis_patients`,
    [],
  );
  return res.rows[0]?.max ?? "";
}

/** Return all patient_codes currently in the DB (for integrity-check gap detection). */
export async function getAllPatientCodes(): Promise<string[]> {
  const res = await query<{ patient_code: string }>(
    `SELECT patient_code FROM vietmis_patients ORDER BY patient_code`,
    [],
  );
  return res.rows.map((r) => r.patient_code);
}

export async function getPatientFreshnessSnapshot(
  patientCode: string,
): Promise<PatientFreshnessSnapshot | null> {
  const res = await query<{
    patient_code:       string;
    last_exam_date_raw: string | null;
    last_diagnosis_raw: string | null;
    full_name:          string | null;
    phone_raw:          string | null;
    gender_raw:         string | null;
    age_birth_raw:      string | null;
  }>(
    `SELECT
       vp.patient_code,
       vp.last_exam_date_raw,
       vp.full_name,
       vp.phone_raw,
       vp.gender_raw,
       vp.age_birth_raw,
       COALESCE(lp.diagnosis, exam_fb.diagnosis) AS last_diagnosis_raw
     FROM vietmis_patients vp
     LEFT JOIN LATERAL (
       SELECT p.diagnosis
       FROM vietmis_prescriptions p
       WHERE p.patient_code = vp.patient_code
       ORDER BY p.created_at DESC NULLS LAST, p.id DESC
       LIMIT 1
     ) lp ON TRUE
     LEFT JOIN LATERAL (
       SELECT NULLIF(e->>'diagnosis', '') AS diagnosis,
              CASE
                WHEN NULLIF(e->>'date', '') ~ '^\\d{2}/\\d{2}/\\d{4}$'
                THEN to_timestamp(NULLIF(e->>'date', ''), 'DD/MM/YYYY')
                ELSE NULL
              END AS exam_at
       FROM jsonb_array_elements(COALESCE(vp.raw_data->'exams', '[]'::jsonb)) AS e
       ORDER BY exam_at DESC NULLS LAST
       LIMIT 1
     ) exam_fb ON TRUE
     WHERE vp.patient_code = $1
     LIMIT 1`,
    [patientCode],
  );

  const row = res.rows[0];
  if (!row) {
    return null;
  }

  return {
    patientCode:      row.patient_code,
    lastExamDateRaw:  row.last_exam_date_raw,
    lastDiagnosisRaw: row.last_diagnosis_raw,
    fullName:         row.full_name,
    phoneRaw:         row.phone_raw,
    genderRaw:        row.gender_raw,
    ageBirthRaw:      row.age_birth_raw,
  };
}

// ── Patient Files ──────────────────────────────────────────────────────────────

/** Upsert one patient file row. Populates vietmis_patient_id FK via UPDATE WHERE IS NULL. */
export async function upsertPatientFile(f: VietmisPatientFileInsert): Promise<void> {
  await query(
    `INSERT INTO vietmis_patient_files
       (patient_code, file_date_raw, title, file_group, note, file_type,
        source_url, minio_key, file_url, upload_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (patient_code, title, file_date_raw) DO UPDATE SET
       source_url    = COALESCE(EXCLUDED.source_url, vietmis_patient_files.source_url),
       minio_key     = COALESCE(EXCLUDED.minio_key, vietmis_patient_files.minio_key),
       file_url      = COALESCE(EXCLUDED.file_url, vietmis_patient_files.file_url),
       upload_status = EXCLUDED.upload_status,
       last_synced_at = NOW()`,
    [
      f.patient_code, f.file_date_raw, f.title, f.file_group,
      f.note, f.file_type, f.source_url ?? null, f.minio_key, f.file_url, f.upload_status,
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
