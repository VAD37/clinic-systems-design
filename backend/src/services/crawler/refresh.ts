/**
 * refresh.ts — Incremental refresh runners (daily cron).
 *
 * Runs TWO passes for safety (idempotent upserts handle re-processing):
 *   Pass 1 — Patients: collect recent/new patients from list → syncOnePatient each
 *   Pass 2 — Prescriptions: collect recent prescriptions → syncOnePrescription each
 *
 * cutoffPrefix is computed here (the days → "BNYYMMDD" conversion belongs at the
 * orchestrator level, not inside the scraper).
 */

import type { Page, BrowserContext } from "playwright";
import { logger } from "../../shared/logger";
import { collectRefreshRows, dateToBnPrefix } from "../vietmis-crawler/refresh-patients";
import { extractPrescriptionListRows } from "../vietmis-crawler/prescriptions";
import { getMaxPatientCode } from "../db-sync/upsert-patients";
import { syncOnePatient, syncOnePrescription, type SyncSummary, emptySummary } from "./single";

const SVC = "crawler/refresh";

export type RefreshLimits = {
  maxPatients?: number;
  maxPrescriptions?: number;
};

// ── Helpers ────────────────────────────────────────────────────────────────────

function buildCutoffPrefix(days: number): string {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  return dateToBnPrefix(cutoff);
}

// ── Refresh patients ───────────────────────────────────────────────────────────

/**
 * Refresh patients created or examined in the last N days.
 *
 * Queries DB for the current max patient code so the early-stop algorithm can
 * distinguish new patients from recently-updated ones.
 */
export async function runRefreshPatients(
  page: Page,
  context: BrowserContext,
  days: number,
  limits: RefreshLimits = {},
): Promise<SyncSummary> {
  const cutoffPrefix = buildCutoffPrefix(days);
  const maxCode      = await getMaxPatientCode();

  logger.info(SVC, `Refreshing patients — cutoff ${cutoffPrefix}, maxCode "${maxCode}"`);

  const rows = await collectRefreshRows(page, maxCode, cutoffPrefix);
  const rowsToSync = limits.maxPatients ? rows.slice(0, limits.maxPatients) : rows;
  if (limits.maxPatients && rows.length > rowsToSync.length) {
    logger.warn(SVC, `Patient refresh cap applied: syncing ${rowsToSync.length}/${rows.length}`);
  }
  const summary = emptySummary(rowsToSync.length);

  for (const row of rowsToSync) {
    try {
      await syncOnePatient(page, context, row.code, {
        createdDateRaw:  row.createdDateRaw,
        lastExamDateRaw: row.lastExamDateRaw,
      });
      summary.passed++;
      logger.info(SVC, `✓ ${row.code}`);
    } catch (err) {
      summary.failed++;
      summary.errors.push({ code: row.code, error: String(err) });
      logger.error(SVC, `✗ ${row.code}`, err instanceof Error ? err : new Error(String(err)));
    }
  }
  return summary;
}

// ── Refresh prescriptions ──────────────────────────────────────────────────────

/**
 * Refresh prescriptions visible on the current list page.
 *
 * The caller is responsible for navigating to the prescriptions list before calling.
 * Typically the default authenticated page already shows prescriptions.
 */
export async function runRefreshPrescriptions(
  page: Page,
  limits: RefreshLimits = {},
): Promise<SyncSummary> {
  logger.info(SVC, "Refreshing prescriptions from list");

  const listRows = await extractPrescriptionListRows(page);
  const rowsToSync = limits.maxPrescriptions ? listRows.slice(0, limits.maxPrescriptions) : listRows;
  if (limits.maxPrescriptions && listRows.length > rowsToSync.length) {
    logger.warn(SVC, `Prescription refresh cap applied: syncing ${rowsToSync.length}/${listRows.length}`);
  }
  const summary  = emptySummary(rowsToSync.length);

  for (const row of rowsToSync) {
    const code = row.prescriptionCode;
    try {
      await syncOnePrescription(page, row);
      summary.passed++;
      logger.info(SVC, `✓ ${code}`);
    } catch (err) {
      summary.failed++;
      summary.errors.push({ code, error: String(err) });
      logger.error(SVC, `✗ ${code}`, err instanceof Error ? err : new Error(String(err)));
    }
  }
  return summary;
}

// ── Full refresh (both passes) ─────────────────────────────────────────────────

/**
 * Run both patient and prescription refresh in sequence.
 * Idempotent — safe to re-run; existing records are updated, not duplicated.
 */
export async function runFullRefresh(
  page: Page,
  context: BrowserContext,
  days: number,
  limits: RefreshLimits = {},
): Promise<{ patients: SyncSummary; prescriptions: SyncSummary }> {
  logger.info(SVC, `Full refresh — last ${days} day(s)`);

  const patients      = await runRefreshPatients(page, context, days, limits);
  const prescriptions = await runRefreshPrescriptions(page, limits);

  logger.info(
    SVC,
    `Full refresh done — patients: ${patients.passed}/${patients.total}, prescriptions: ${prescriptions.passed}/${prescriptions.total}`,
  );
  return { patients, prescriptions };
}
