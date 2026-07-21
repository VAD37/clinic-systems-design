/**
 * daily-maintenance.ts — Full nightly patient sweep + DB gap repair.
 *
 * Runs phased maintenance in order:
 *   Phase 0 — Patient list freshness scan: compares vietmis list against DB, re-crawls drifted patients; then syncs clients table.
 *   Phase 1 — DB-driven repair: queries for inconsistent rows, re-crawls affected patients/prescriptions.
 *   Phase 2 — Recent resync: force-refresh today + yesterday prescriptions to catch nurse/doctor edits.
 *   Phase 3 — Full gap detection: vietmis.vn vs DB comparison.
 *   Phase 4 — Client date reconciliation: recompute all clients.last/next exam dates from prescriptions.
 *   Phase 5 — Orphan cleanup: skip pending events whose prescription_code is no longer current.
 *
 * Caller (scheduler) owns browser open/close — this function receives page + ctx.
 * Previously cron-sync-patients (02:00 VN) ran Phase 0 separately. Merged here to
 * share one browser session and one run-log entry for the full nightly sweep.
 */

import type { Page, BrowserContext } from "playwright";
import { query }                        from "../../db/client";
import { logger }                       from "../../shared/logger";
import { syncOnePatient, syncOnePrescription } from "../crawler/single";
import { runIntegrityCheck, type IntegrityCheckResult } from "../crawler/integrity-check";
import { scrapePrescDetailTyped }       from "../vietmis-crawler/prescription-detail";
import { upsertPrescriptionMedicines }  from "../db-sync/upsert-prescriptions";
import {
  refreshClientExamDatesByPatientCode,
  refreshAllClientExamDates,
  syncClientsFromVietmis,
  type ClientExamDateReconcileSummary,
  type SyncSummary,
} from "../db-sync/clients";
import { skipOrphanedPendingEvents, failOrphanedPendingEvents } from "../../shared/db/workflows";
import { pruneOpsLog }                 from "../../shared/db/ops-log";
import { runPatientMismatchRefresh, type PatientMismatchRefreshSummary } from "./patient-mismatch-refresh";
import {
  goToPrescriptionListPage,
  extractPrescriptionListRows,
} from "../vietmis-crawler/prescriptions";
import {
  setMaxPageSize,
  setDateRange,
  getPageCount,
  goToPage,
} from "../vietmis-crawler/page-helpers";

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

/** Returns patient_codes from clients where phone is null — re-crawl may recover it from vietmis. */
export async function queryMissingPhone(): Promise<string[]> {
  const res = await query<{ patient_code: string }>(
    `SELECT patient_code FROM clients
      WHERE phone_normalized IS NULL
        AND patient_code IS NOT NULL`,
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

// ── Recent-prescription force-resync ──────────────────────────────────────────

export type RecentPrescriptionSummary = {
  refreshedPatients:      number;
  refreshedPrescriptions: number;
  failed:                 number;
};

/**
 * Force re-sync every patient and prescription from the past `daysBack` days
 * (today + yesterday by default).
 *
 * Uses the prescription list date filter to narrow the vietmis query, then
 * re-scrapes each matching row unconditionally — no DB existence check needed
 * since upsert handles duplicates safely.
 */
export async function refreshRecentPrescriptions(
  page: Page,
  ctx: BrowserContext,
  daysBack = 1,
): Promise<RecentPrescriptionSummary> {
  const result: RecentPrescriptionSummary = {
    refreshedPatients:      0,
    refreshedPrescriptions: 0,
    failed:                 0,
  };

  const now       = new Date();
  const fromDate  = new Date(now.getTime() - daysBack * 86_400_000);

  await goToPrescriptionListPage(page);
  await setDateRange(page, fromDate, now);
  await setMaxPageSize(page, SVC);

  const totalPages       = await getPageCount(page);
  const refreshedPatients = new Set<string>();

  logger.info(SVC, `Recent-prescription resync: ${totalPages} page(s), daysBack=${daysBack}`);

  for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
    if (pageNum > 1) await goToPage(page, pageNum);

    const rows = await extractPrescriptionListRows(page);
    for (const row of rows) {
      const patientCode      = row.patient.patientCode;
      const prescriptionCode = row.prescriptionCode;

      if (!patientCode) {
        result.failed++;
        continue;
      }

      try {
        if (!refreshedPatients.has(patientCode)) {
          await syncOnePatient(page, ctx, patientCode);
          refreshedPatients.add(patientCode);
          result.refreshedPatients = refreshedPatients.size;
        }
        await syncOnePrescription(page, row);
        result.refreshedPrescriptions++;
        logger.info(SVC, `Recent resync: ${prescriptionCode}`);
      } catch (err) {
        result.failed++;
        logger.error(SVC, `Recent resync failed: ${prescriptionCode}`, { err: String(err) });
      }
    }
  }

  logger.info(SVC, "Recent-prescription resync complete", result);
  return result;
}

// ── Main export ───────────────────────────────────────────────────────────────

export type MaintenanceSummary = {
  mismatchRefresh:       PatientMismatchRefreshSummary | null;
  clientSync:            SyncSummary | null;
  patientsRepaired:      number;
  prescriptionsRepaired: number;
  recentResync:          RecentPrescriptionSummary | null;
  gapCheckResult:        IntegrityCheckResult | null;
  clientDateReconcile:   ClientExamDateReconcileSummary | null;
  opsLogPruned:          number | null;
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
  let mismatchRefresh: PatientMismatchRefreshSummary | null = null;
  let clientSync: SyncSummary | null = null;

  // ── Phase 0: patient list freshness scan + client sync ─────────────────────
  // Re-crawl patients whose vietmis list data (last_exam_date, last_diagnosis)
  // has drifted from the DB, then rebuild the clients table.
  // Reuses the already-open browser session (no second login needed).

  logger.info(SVC, "Phase 0: patient mismatch scan starting");
  try {
    mismatchRefresh = await runPatientMismatchRefresh({}, page, ctx);
    logger.info(SVC, "Phase 0: mismatch refresh complete", mismatchRefresh);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push({ code: "mismatch-refresh", error: msg });
    logger.error(SVC, "Phase 0: mismatch refresh failed", err instanceof Error ? err : new Error(msg));
  }

  logger.info(SVC, "Phase 0: client sync starting");
  try {
    clientSync = await syncClientsFromVietmis();
    logger.info(SVC, "Phase 0: client sync complete", clientSync);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push({ code: "client-sync", error: msg });
    logger.error(SVC, "Phase 0: client sync failed", err instanceof Error ? err : new Error(msg));
  }

  // ── Phase 1a: collect patient codes to repair ─────────────────────────────

  const [brokenLinks, staleDates, missingFiles, missingPhone] = await Promise.all([
    queryBrokenClientLinks(),
    queryStaleDatesOrDiagnosis(),
    queryMissingFileUploads(),
    queryMissingPhone(),
  ]);

  const patientCodeSet = new Set([...brokenLinks, ...staleDates, ...missingFiles, ...missingPhone]);
  const patientCodes   = Array.from(patientCodeSet);

  const prescCodes = await queryMissingPrescriptionDetail();

  logger.info(SVC, "repair phase starting", {
    brokenLinks:    brokenLinks.length,
    staleDates:     staleDates.length,
    missingFiles:   missingFiles.length,
    missingPhone:   missingPhone.length,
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

  // ── Phase 2: today + yesterday force-resync ────────────────────────────────
  // Unconditionally re-crawl every prescription (and its patient) from the last
  // 2 days so any edits made by nurses/doctors after the incremental run are
  // picked up before the daily gap detection.

  logger.info(SVC, "recent prescription resync phase starting (today + yesterday)");
  let recentResync: RecentPrescriptionSummary | null = null;
  try {
    recentResync = await refreshRecentPrescriptions(page, ctx, 1);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push({ code: "recent-resync", error: msg });
    logger.error(SVC, "recent prescription resync failed", err instanceof Error ? err : new Error(msg));
  }

  // ── Phase 3: full gap detection ────────────────────────────────────────────

  logger.info(SVC, "gap detection phase starting (full vietmis vs DB scan)");
  let gapCheckResult: IntegrityCheckResult | null = null;
  try {
    gapCheckResult = await runIntegrityCheck(page, ctx);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push({ code: "gap-detection", error: msg });
    logger.error(SVC, "gap detection failed", err instanceof Error ? err : new Error(msg));
  }

  // ── Phase 4: reconcile all client exam dates from DB prescriptions ───────
  // IMPORTANT: this phase is workflow-neutral and never creates/supersedes events.
  let clientDateReconcile: ClientExamDateReconcileSummary | null = null;
  logger.info(SVC, "Phase 4: client exam-date reconciliation starting");
  try {
    clientDateReconcile = await refreshAllClientExamDates();
    logger.info(SVC, "Phase 4: client exam-date reconciliation complete", clientDateReconcile);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push({ code: "client-date-reconcile", error: msg });
    logger.error(SVC, "Phase 4: client exam-date reconciliation failed", err instanceof Error ? err : new Error(msg));
  }

  // ── Phase 5: Skip orphaned pending events ────────────────────────────────
  // Safety net: marks pending events as skipped when their prescription_code
  // is no longer the most recent for their patient (supersession miss catch).
  const orphanCount = await skipOrphanedPendingEvents();
  if (orphanCount > 0) {
    logger.info(SVC, `Phase 5: skipped ${orphanCount} orphaned pending event(s)`);
  } else {
    logger.info(SVC, "Phase 5: no orphaned events found");
  }

  // F5: also fail events whose clients row was deleted out from under them.
  // Without this, the LEFT JOIN in getPendingEvents would let them sit pending
  // forever (no recipient → handler skips → drainer keeps re-driving).
  const orphanClientCount = await failOrphanedPendingEvents();
  if (orphanClientCount > 0) {
    logger.info(SVC, `Phase 5b: failed ${orphanClientCount} pending event(s) with no live client row`);
  }

  // ── Phase 6: prune the structured-log severity sink (ops_log) ──────────────
  // Keep 30 days of warn/error rows so NocoDB stays fast; older rows are dropped.
  // A prune failure must not fail the whole sweep — record it and move on.
  let opsLogPruned: number | null = null;
  try {
    opsLogPruned = await pruneOpsLog(30);
    if (opsLogPruned > 0) logger.info(SVC, `Phase 6: pruned ${opsLogPruned} ops_log row(s) older than 30 days`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push({ code: "ops-log-prune", error: msg });
    logger.error(SVC, "Phase 6: ops_log prune failed", err instanceof Error ? err : new Error(msg));
  }

  const summary: MaintenanceSummary = {
    mismatchRefresh,
    clientSync,
    patientsRepaired,
    prescriptionsRepaired,
    recentResync,
    gapCheckResult,
    clientDateReconcile,
    opsLogPruned,
    errors,
  };

  logger.info(SVC, "daily maintenance complete", {
    mismatchedPatients:           mismatchRefresh?.mismatchedPatients    ?? null,
    clientsSynced:                clientSync                              ?? null,
    patientsRepaired,
    prescriptionsRepaired,
    recentPatientsRefreshed:      recentResync?.refreshedPatients      ?? null,
    recentPrescriptionsRefreshed: recentResync?.refreshedPrescriptions ?? null,
    gapPatients:      gapCheckResult?.patients.passed ?? null,
    gapPrescriptions: gapCheckResult?.prescriptions.passed ?? null,
    clientDatesRecalculated: clientDateReconcile?.recalculated ?? null,
    clientDatesNulled: clientDateReconcile?.nulled ?? null,
    errorCount:       errors.length,
  });

  return summary;
}
