/**
 * query-patients.ts — Read-only query helpers for patient + prescription data.
 * Used by workflows, zalo, and tests. Never writes to DB.
 */

import { query } from "../../db/client";
import type {
  Client,
  VietmisPrescription,
  VietmisPrescriptionMedicine,
} from "../schema";

export type ClientFullRecord = {
  client:             Client;
  latestPrescription: VietmisPrescription | null;
  medicines:          VietmisPrescriptionMedicine[];
  examHistory:        VietmisPrescription[];
};

/** Get the most recent prescription for a client UUID. */
export async function getLatestPrescriptionForClient(
  clientId: string,
): Promise<VietmisPrescription | null> {
  const res = await query(
    `SELECT vp.*
       FROM vietmis_prescriptions vp
       JOIN clients c ON vp.patient_code = c.patient_code
      WHERE c.id = $1
      ORDER BY vp.created_at_unix DESC NULLS LAST
      LIMIT 1`,
    [clientId],
  );
  return (res.rows[0] as VietmisPrescription) ?? null;
}

/** Get all medicines for a prescription, ordered by sort_order. */
export async function getPrescriptionMedicines(
  prescriptionCode: string,
): Promise<VietmisPrescriptionMedicine[]> {
  const res = await query(
    `SELECT * FROM vietmis_prescription_medicines
      WHERE prescription_code = $1
      ORDER BY sort_order`,
    [prescriptionCode],
  );
  return res.rows as VietmisPrescriptionMedicine[];
}

/** Get full exam history (all prescriptions) for a client, newest first. */
export async function getClientExamHistory(
  clientId: string,
): Promise<VietmisPrescription[]> {
  const res = await query(
    `SELECT vp.*
       FROM vietmis_prescriptions vp
       JOIN clients c ON vp.patient_code = c.patient_code
      WHERE c.id = $1
      ORDER BY vp.created_at_unix DESC NULLS LAST`,
    [clientId],
  );
  return res.rows as VietmisPrescription[];
}

/** Composite: client row + latest prescription + medicines + full exam history. */
export async function getClientFullRecord(clientId: string): Promise<ClientFullRecord> {
  const clientRes = await query(
    `SELECT * FROM clients WHERE id = $1`,
    [clientId],
  );
  const client = clientRes.rows[0] as Client;

  const [latestPrescription, examHistory] = await Promise.all([
    getLatestPrescriptionForClient(clientId),
    getClientExamHistory(clientId),
  ]);

  const medicines = latestPrescription
    ? await getPrescriptionMedicines(latestPrescription.prescription_code)
    : [];

  return { client, latestPrescription, medicines, examHistory };
}
