/**
 * integrity-check.ts — Post-migration gap checker (weekly cron).
 *
 * Compares all codes on vietmis against all codes in the DB.
 * Any code present on vietmis but missing from DB is synced.
 *
 * This is the safety net: daily refresh handles recent records,
 * integrity-check catches anything missed due to timing or transient errors.
 *
 * Warning: this function loads ALL BN/DT codes from vietmis (full pagination).
 * On a large clinic it may take several minutes. Schedule weekly, not hourly.
 */

import type { Page, BrowserContext } from "playwright";
import { logger } from "../../shared/logger";
import { collectPatientListRows } from "../vietmis-crawler/patient-detail";
import { extractPrescriptionListRows } from "../vietmis-crawler/prescriptions";
import { getAllPatientCodes } from "../db-sync/upsert-patients";
import { getAllPrescriptionCodes } from "../db-sync/upsert-prescriptions";
import { syncOnePatient, syncOnePrescription, type SyncSummary, emptySummary } from "./single";

const SVC = "crawler/integrity-check";

export type IntegrityCheckResult = {
  patients:      SyncSummary & { missingCount: number };
  prescriptions: SyncSummary & { missingCount: number };
};

/**
 * Run the integrity check:
 *   1. Collect all BN codes from vietmis (full list, all pages)
 *   2. Compare with DB — find missing patient codes
 *   3. Sync each missing patient
 *   4. Collect all DT codes from vietmis
 *   5. Compare with DB — find missing prescription codes
 *   6. Sync each missing prescription
 */
export async function runIntegrityCheck(
  page: Page,
  context: BrowserContext,
): Promise<IntegrityCheckResult> {
  logger.info(SVC, "Starting integrity check — collecting all vietmis codes");

  // ── 1. Patients ──────────────────────────────────────────────────────────────

  const vietmisRows    = await collectPatientListRows(page);
  const vietmisCodes   = new Set(vietmisRows.map((r) => r.code));
  const dbCodes        = new Set(await getAllPatientCodes());
  const missingPatients = vietmisRows.filter((r) => !dbCodes.has(r.code));

  logger.info(
    SVC,
    `Patients: ${vietmisCodes.size} on vietmis, ${dbCodes.size} in DB, ${missingPatients.length} missing`,
  );

  const patientSummary = emptySummary(missingPatients.length);

  for (const row of missingPatients) {
    try {
      await syncOnePatient(page, context, row.code, {
        createdDateRaw:  row.createdDateRaw,
        lastExamDateRaw: row.lastExamDateRaw,
      });
      patientSummary.passed++;
      logger.info(SVC, `✓ patient ${row.code} (was missing)`);
    } catch (err) {
      patientSummary.failed++;
      patientSummary.errors.push({ code: row.code, error: String(err) });
      logger.error(SVC, `✗ patient ${row.code}`, err instanceof Error ? err : new Error(String(err)));
    }
  }

  // ── 2. Prescriptions ─────────────────────────────────────────────────────────

  const allPrescRows    = await extractPrescriptionListRows(page);
  const vietmisPrescSet = new Set(allPrescRows.map((r) => r.prescriptionCode));
  const dbPrescCodes    = new Set(await getAllPrescriptionCodes());
  const missingPresc    = allPrescRows.filter((r) => !dbPrescCodes.has(r.prescriptionCode));

  logger.info(
    SVC,
    `Prescriptions: ${vietmisPrescSet.size} on vietmis, ${dbPrescCodes.size} in DB, ${missingPresc.length} missing`,
  );

  const prescSummary = emptySummary(missingPresc.length);

  for (const row of missingPresc) {
    const code = row.prescriptionCode;
    try {
      await syncOnePrescription(page, row);
      prescSummary.passed++;
      logger.info(SVC, `✓ prescription ${code} (was missing)`);
    } catch (err) {
      prescSummary.failed++;
      prescSummary.errors.push({ code, error: String(err) });
      logger.error(SVC, `✗ prescription ${code}`, err instanceof Error ? err : new Error(String(err)));
    }
  }

  logger.info(
    SVC,
    `Integrity check done — patients: ${patientSummary.passed}/${patientSummary.total} synced, prescriptions: ${prescSummary.passed}/${prescSummary.total} synced`,
  );

  return {
    patients:      { ...patientSummary,  missingCount: missingPatients.length },
    prescriptions: { ...prescSummary,    missingCount: missingPresc.length },
  };
}
