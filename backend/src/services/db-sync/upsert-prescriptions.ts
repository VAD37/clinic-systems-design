/**
 * upsert-prescriptions.ts — DB write operations for prescription + medicine data.
 *
 * Two prescription upsert paths:
 *   - upsertVietmisPrescription(listRow, detail) — full upsert (migration)
 *   - upsertVietmisPrescriptionRow(minimal)      — light upsert (activity poller, no detail scrape)
 * Both populate the vietmis_patient_id FK via UPDATE WHERE IS NULL.
 */

import { query } from "../../db/client";
import { refreshClientExamDatesByPatientCode } from "./clients";
import type {
  CrawlerPrescriptionListRow,
  CrawlerPrescriptionDetail,
  CrawlerMedicineItem,
  VietmisPrescriptionInsert,
} from "../../shared/schema";

// ── Prescriptions ──────────────────────────────────────────────────────────────

/** Full upsert — merges list row + detail page. Detail page diagnosis is authoritative. */
export async function upsertVietmisPrescription(
  listRow: CrawlerPrescriptionListRow,
  detail: CrawlerPrescriptionDetail,
): Promise<void> {
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, row_id, reason_for_visit, diagnosis,
        next_exam_date_raw, next_exam_date_at, doctor_name, created_date_raw,
        created_at, raw_data, first_synced_at, last_synced_at)
     VALUES ($1,$2,$3,$4,$5,
       $6,
       CASE WHEN $6::text IS NULL OR $6::text = '' OR $6::text !~ '^\\d{1,2}/\\d{1,2}/\\d{4}$'
            -- F6: accept single-digit day/month (e.g. '5/3/2026') so non-zero-padded
            -- vietmis dates aren't silently NULLed while next_exam_date_raw is kept.
            THEN NULL
            ELSE to_timestamp($6::text, 'DD/MM/YYYY')
       END,
       $7,$8,
       CASE WHEN $8::text IS NULL OR $8::text = '' OR split_part($8::text, ' ', 1) !~ '^\\d{1,2}/\\d{1,2}/\\d{4}$'
            -- F6: accept single-digit day/month in created_date_raw too.
            THEN NULL
            ELSE to_timestamp($8::text, 'DD/MM/YYYY HH24:MI')
       END,
       $9,NOW(),NOW())
     ON CONFLICT (prescription_code) DO UPDATE SET
       row_id              = COALESCE(EXCLUDED.row_id, vietmis_prescriptions.row_id),
       reason_for_visit   = COALESCE(EXCLUDED.reason_for_visit, vietmis_prescriptions.reason_for_visit),
       diagnosis          = COALESCE(EXCLUDED.diagnosis, vietmis_prescriptions.diagnosis),
       next_exam_date_raw = COALESCE(EXCLUDED.next_exam_date_raw, vietmis_prescriptions.next_exam_date_raw),
       next_exam_date_at  = COALESCE(EXCLUDED.next_exam_date_at, vietmis_prescriptions.next_exam_date_at),
       doctor_name        = COALESCE(EXCLUDED.doctor_name, vietmis_prescriptions.doctor_name),
       created_date_raw   = COALESCE(NULLIF(EXCLUDED.created_date_raw, ''), vietmis_prescriptions.created_date_raw),
       created_at         = COALESCE(EXCLUDED.created_at, vietmis_prescriptions.created_at),
       raw_data           = EXCLUDED.raw_data,
       last_synced_at     = NOW()`,
    [
      listRow.prescriptionCode,
      listRow.patient.patientCode,
      listRow.rowId ?? null,
      detail.reasonForVisit ?? null,
      detail.diagnosis ?? listRow.diagnosis ?? null,
      listRow.revisitDateRaw || null,
      listRow.doctorName ?? null,
      listRow.createdDateRaw || null,
      { listRow, detail } as unknown,
    ],
  );
  // Populate vietmis_patient_id FK (idempotent)
  await query(
    `UPDATE vietmis_prescriptions pr
        SET vietmis_patient_id = vp.id
       FROM vietmis_patients vp
      WHERE pr.patient_code = vp.patient_code
        AND pr.vietmis_patient_id IS NULL`,
    [],
  );
  await refreshClientExamDatesByPatientCode(listRow.patient.patientCode);
}

/**
 * Light upsert for the activity poller — only has activity-feed data, no detail scrape.
 * Preserves existing reason_for_visit if already scraped.
 */
export async function upsertVietmisPrescriptionRow(p: VietmisPrescriptionInsert): Promise<void> {
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, row_id, reason_for_visit, diagnosis,
        next_exam_date_raw, next_exam_date_at, doctor_name, created_date_raw,
        created_at, raw_data, first_synced_at, last_synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW())
     ON CONFLICT (prescription_code) DO UPDATE SET
       row_id          = COALESCE(EXCLUDED.row_id, vietmis_prescriptions.row_id),
       diagnosis      = COALESCE(EXCLUDED.diagnosis, vietmis_prescriptions.diagnosis),
       next_exam_date_raw = COALESCE(EXCLUDED.next_exam_date_raw, vietmis_prescriptions.next_exam_date_raw),
       next_exam_date_at  = COALESCE(EXCLUDED.next_exam_date_at, vietmis_prescriptions.next_exam_date_at),
       doctor_name    = COALESCE(EXCLUDED.doctor_name, vietmis_prescriptions.doctor_name),
       created_date_raw = COALESCE(NULLIF(EXCLUDED.created_date_raw, ''), vietmis_prescriptions.created_date_raw),
       created_at       = COALESCE(EXCLUDED.created_at, vietmis_prescriptions.created_at),
       raw_data       = EXCLUDED.raw_data,
       last_synced_at = NOW()`,
    [
      p.prescription_code, p.patient_code, p.row_id ?? null,
      p.reason_for_visit ?? null, p.diagnosis ?? null,
      p.next_exam_date_raw ?? null, p.next_exam_date_at ?? null,
      p.doctor_name ?? null, p.created_date_raw ?? null,
      p.created_at ?? null, p.raw_data ?? null,
    ],
  );
  await query(
    `UPDATE vietmis_prescriptions pr
        SET vietmis_patient_id = vp.id
       FROM vietmis_patients vp
      WHERE pr.patient_code = vp.patient_code
        AND pr.vietmis_patient_id IS NULL`,
    [],
  );
  await refreshClientExamDatesByPatientCode(p.patient_code);
}

// ── Medicines ──────────────────────────────────────────────────────────────────

/** Delete + re-insert all medicines for a prescription. Populates vietmis_prescription_id FK. */
export async function upsertPrescriptionMedicines(
  prescriptionCode: string,
  medicines: CrawlerMedicineItem[],
): Promise<void> {
  await query(
    `DELETE FROM vietmis_prescription_medicines WHERE prescription_code = $1`,
    [prescriptionCode],
  );
  for (let i = 0; i < medicines.length; i++) {
    const m = medicines[i];
    await query(
      `INSERT INTO vietmis_prescription_medicines
         (prescription_code, sort_order, medicine_id_raw, medicine_id, name, quantity, unit, usage)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (prescription_code, sort_order) DO UPDATE SET
         medicine_id_raw = EXCLUDED.medicine_id_raw,
         medicine_id     = EXCLUDED.medicine_id,
         name            = EXCLUDED.name,
         quantity        = EXCLUDED.quantity,
         unit            = EXCLUDED.unit,
         usage           = EXCLUDED.usage`,
      [prescriptionCode, i, m.medicineIdRaw, m.medicineId ?? null,
       m.name, m.quantity ?? null, m.unit ?? null, m.usage ?? null],
    );
  }
  // Populate vietmis_prescription_id FK (idempotent)
  await query(
    `UPDATE vietmis_prescription_medicines pm
        SET vietmis_prescription_id = pr.id
       FROM vietmis_prescriptions pr
      WHERE pm.prescription_code = pr.prescription_code
        AND pm.vietmis_prescription_id IS NULL`,
    [],
  );
}

// ── Query helpers ──────────────────────────────────────────────────────────────

/** Return all prescription_codes currently in the DB (for integrity-check gap detection). */
export async function getAllPrescriptionCodes(): Promise<string[]> {
  const res = await query<{ prescription_code: string }>(
    `SELECT prescription_code FROM vietmis_prescriptions ORDER BY prescription_code`,
    [],
  );
  return res.rows.map((r) => r.prescription_code);
}

/** Return the highest prescription_code in the DB. Returns "" when the table is empty. */
export async function getMaxPrescriptionCode(): Promise<string> {
  // Cast the numeric suffix to BIGINT so MAX() compares by value, not lexicographically.
  // 'DT' || MAX(...) reconstructs the full code from the highest numeric suffix.
  const res = await query<{ max: string | null }>(
    `SELECT 'DT' || MAX(CAST(SUBSTRING(prescription_code FROM 3) AS BIGINT)) AS max
       FROM vietmis_prescriptions
      WHERE prescription_code ~ '^DT\\d{9,}$'`,
    [],
  );
  return res.rows[0]?.max ?? "";
}
