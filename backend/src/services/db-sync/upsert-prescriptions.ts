/**
 * upsert-prescriptions.ts — DB write operations for prescription + medicine data.
 *
 * Two prescription upsert paths:
 *   - upsertVietmisPrescription(listRow, detail) — full upsert (migration)
 *   - upsertVietmisPrescriptionRow(minimal)      — light upsert (activity poller, no detail scrape)
 * Both populate the vietmis_patient_id FK via UPDATE WHERE IS NULL.
 */

import { query } from "../../db/client";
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
        next_exam_date_raw, next_exam_date, doctor_name, created_date_raw,
        created_at_unix, raw_data, first_synced_at, last_synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,
       CASE WHEN $6 IS NULL THEN NULL
            ELSE to_timestamp(0) END,
       $7,$8,$9,$10,NOW(),NOW())
     ON CONFLICT (prescription_code) DO UPDATE SET
       reason_for_visit = COALESCE(EXCLUDED.reason_for_visit, vietmis_prescriptions.reason_for_visit),
       diagnosis        = COALESCE(EXCLUDED.diagnosis, vietmis_prescriptions.diagnosis),
       next_exam_date_raw = COALESCE(EXCLUDED.next_exam_date_raw, vietmis_prescriptions.next_exam_date_raw),
       doctor_name      = COALESCE(EXCLUDED.doctor_name, vietmis_prescriptions.doctor_name),
       raw_data         = EXCLUDED.raw_data,
       last_synced_at   = NOW()`,
    [
      listRow.prescriptionCode,
      listRow.patient.patientCode,
      listRow.rowId ?? null,
      detail.reasonForVisit ?? null,
      detail.diagnosis ?? listRow.diagnosis ?? null,
      listRow.revisitDateRaw ?? null,
      listRow.doctorName ?? null,
      listRow.createdDateRaw ?? null,
      listRow.createdAtUnix ?? null,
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
}

/**
 * Light upsert for the activity poller — only has activity-feed data, no detail scrape.
 * Used by scheduler/activities.ts. Preserves existing reason_for_visit if already scraped.
 */
export async function upsertVietmisPrescriptionRow(p: VietmisPrescriptionInsert): Promise<void> {
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, row_id, reason_for_visit, diagnosis,
        next_exam_date_raw, next_exam_date, doctor_name, created_date_raw,
        created_at_unix, raw_data, first_synced_at, last_synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW())
     ON CONFLICT (prescription_code) DO UPDATE SET
       diagnosis      = COALESCE(EXCLUDED.diagnosis, vietmis_prescriptions.diagnosis),
       doctor_name    = COALESCE(EXCLUDED.doctor_name, vietmis_prescriptions.doctor_name),
       raw_data       = EXCLUDED.raw_data,
       last_synced_at = NOW()`,
    [
      p.prescription_code, p.patient_code, p.row_id ?? null,
      p.reason_for_visit ?? null, p.diagnosis ?? null,
      p.next_exam_date_raw ?? null, p.next_exam_date ?? null,
      p.doctor_name ?? null, p.created_date_raw ?? null,
      p.created_at_unix ?? null, p.raw_data ?? null,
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
