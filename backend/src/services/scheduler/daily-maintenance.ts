/**
 * daily-maintenance.ts — Daily DB gap detection and repair.
 *
 * Runs two phases:
 *   Phase 1 — DB-driven repair: queries for inconsistent rows, re-crawls affected patients/prescriptions.
 *   Phase 2 — Gap detection:    full vietmis.vn vs DB comparison (same as former weekly integrity-check).
 *
 * Checks performed (in order):
 *   1. vietmis_patients with client_id IS NULL         → re-crawl patient
 *   2. clients with stale exam dates or missing diagnosis + has prescriptions → re-crawl patient
 *   3. vietmis_patient_files with minio_key IS NULL    → re-crawl patient (syncOnePatient handles files)
 *   4. vietmis_prescriptions with diagnosis IS NULL    → re-scrape detail page + update row
 *   5. Full vietmis.vn gap scan (runIntegrityCheck)
 *
 * Caller (scheduler) owns browser open/close — this function receives page + ctx.
 */

import type { Page, BrowserContext } from "playwright";
import { query }                        from "../../db/client";
import { logger }                       from "../../shared/logger";
import { syncOnePatient }               from "../crawler/single";
import { runIntegrityCheck, type IntegrityCheckResult } from "../crawler/integrity-check";
import { scrapePrescDetailTyped }       from "../vietmis-crawler/prescription-detail";
import { upsertPrescriptionMedicines }  from "../db-sync/upsert-prescriptions";
import { refreshClientExamDatesByPatientCode } from "../db-sync/clients";
import { skipOrphanedPendingEvents }    from "../../shared/db/workflows";

const SVC = "cron/daily-maintenance";

// ── Query helpers (pure SQL → patient/prescription codes) ─────────────────────

/** Returns patient_codes from vietmis_patients where the client link is broken. */
export async function queryBrokenClientLinks(): Promise<string[]> {
  const res = await query<{ patient_code: string }>(
    "SELECT patient_code FROM vietmis_patients WHERE client_id IS NULL",
  );
  return res.rows.map((r) => r.patient_code);
}

/**
 * Returns patient_codes from clients where exam date or diagnosis is missing
 * AND the patient has at least one prescription in the DB (so we have data to restore).
 */
export async function queryStaleDatesOrDiagnosis(): Promise<string[]> {
  const res = await query<{ patient_code: string }>(
    `SELECT c.patient_code
     FROM clients c
     WHERE (c.last_examination_date IS NULL OR c.last_diagnosis IS NULL)
       AND c.patient_code IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM vietmis_prescriptions p
         WHERE p.patient_code = c.patient_code
       )`,
  );
  return res.rows.map((r) => r.patient_code);
}

/** Returns distinct patient_codes from vietmis_patient_files where the MinIO upload is missing. */
export async function queryMissingFileUploads(): Promise<string[]> {
  const res = await query<{ patient_code: string }>(
    "SELECT DISTINCT patient_code FROM vietmis_patient_files WHERE minio_key IS NULL",
  );
  return res.rows.map((r) => r.patient_code);
}

/** Returns prescription_codes from vietmis_prescriptions where diagnosis is NULL. */
export async function queryMissingPrescriptionDetail(): Promise<string[]> {
  const res = await query<{ prescription_code: string }>(
    "SELECT prescription_code FROM vietmis_prescriptions WHERE diagnosis IS NULL",
  );
  return res.rows.map((r) => r.prescription_code);
}

// ── Repair helper ─────────────────────────────────────────────────────────────

/** Re-scrape prescription detail page and update the DB row + medicines. */
async function repairPrescriptionDetail(page: Page, code: string): Promise<void> {
  const detail = await scrapePrescDetailTyped(page, code);
  await query(
    `UPDATE vietmis_prescriptions
     SET diagnosis = $2, reason_for_visit = $3, last_synced_at = NOW()
     WHERE prescription_code = $1`,
    [code, detail.diagnosis, detail.reasonForVisit],
  );
  await upsertPrescriptionMedicines(code, detail.medicines);

  // Refresh client exam dates — the prescription's diagnosis feeds clients.last_diagnosis.
  const row = await query<{ patient_code: string }>(
    "SELECT patient_code FROM vietmis_prescriptions WHERE prescription_code = $1",
    [code],
  );
  if (row.rows[0]?.patient_code) {
    await refreshClientExamDatesByPatientCode(row.rows[0].patient_code);
  }
}

// ── Main export ───────────────────────────────────────────────────────────────

export type MaintenanceSummary = {
  patientsRepaired:      number;
  prescriptionsRepaired: number;
  gapCheckResult:        IntegrityCheckResult | null;
  errors:                Array<{ code: string; error: string }>;
};

/**
 * Run daily maintenance: repair DB inconsistencies then run full gap detection.
 * Browser context must already be open and authenticated — caller owns open/close.
 */
export async function runDailyMaintenance(
  page: Page,
  ctx: BrowserContext,
): Promise<MaintenanceSummary> {
  const errors: Array<{ code: string; error: string }> = [];
  let patientsRepaired      = 0;
  let prescriptionsRepaired = 0;

  // ── Phase 1a: collect patient codes to repair ─────────────────────────────

  const [brokenLinks, staleDates, missingFiles] = await Promise.all([
    queryBrokenClientLinks(),
    queryStaleDatesOrDiagnosis(),
    queryMissingFileUploads(),
  ]);

  const patientCodeSet = new Set([...brokenLinks, ...staleDates, ...missingFiles]);
  const patientCodes   = Array.from(patientCodeSet);

  const prescCodes = await queryMissingPrescriptionDetail();

  logger.info(SVC, "repair phase starting", {
    brokenLinks:    brokenLinks.length,
    staleDates:     staleDates.length,
    missingFiles:   missingFiles.length,
    patientsTotal:  patientCodes.length,
    prescriptions:  prescCodes.length,
  });

  // ── Phase 1b: repair patients ─────────────────────────────────────────────

  for (const code of patientCodes) {
    try {
      await syncOnePatient(page, ctx, code);
      patientsRepaired++;
      logger.info(SVC, `✓ patient repaired: ${code}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push({ code, error: msg });
      logger.error(SVC, `✗ patient repair failed: ${code}`, err instanceof Error ? err : new Error(msg));
    }
  }

  // ── Phase 1c: repair prescription details ────────────────────────────────

  for (const code of prescCodes) {
    try {
      await repairPrescriptionDetail(page, code);
      prescriptionsRepaired++;
      logger.info(SVC, `✓ prescription repaired: ${code}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push({ code, error: msg });
      logger.error(SVC, `✗ prescription repair failed: ${code}`, err instanceof Error ? err : new Error(msg));
    }
  }

  // ── Phase 2: full gap detection ────────────────────────────────────────────

  logger.info(SVC, "gap detection phase starting (full vietmis vs DB scan)");
  let gapCheckResult: IntegrityCheckResult | null = null;
  try {
    gapCheckResult = await runIntegrityCheck(page, ctx);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push({ code: "gap-detection", error: msg });
    logger.error(SVC, "gap detection failed", err instanceof Error ? err : new Error(msg));
  }

  // ── Phase 3: Skip orphaned pending events ────────────────────────────────
  // Safety net: marks pending events as skipped when their prescription_code
  // is no longer the most recent for their patient (supersession miss catch).
  const orphanCount = await skipOrphanedPendingEvents();
  if (orphanCount > 0) {
    logger.info(SVC, `Phase 3: skipped ${orphanCount} orphaned pending event(s)`);
  } else {
    logger.info(SVC, "Phase 3: no orphaned events found");
  }

  const summary: MaintenanceSummary = {
    patientsRepaired,
    prescriptionsRepaired,
    gapCheckResult,
    errors,
  };

  logger.info(SVC, "daily maintenance complete", {
    patientsRepaired,
    prescriptionsRepaired,
    gapPatients:      gapCheckResult?.patients.passed ?? null,
    gapPrescriptions: gapCheckResult?.prescriptions.passed ?? null,
    errorCount:       errors.length,
  });

  return summary;
}
