/**
 * migration.ts — One-time full migration runners.
 *
 * Used for initial database population. Each function loops through all records
 * from vietmis one at a time, calling the per-record sync pipeline in single.ts.
 *
 * Run once, then switch to refresh.ts for ongoing incremental sync.
 */

import type { Page, BrowserContext } from "playwright";
import { logger } from "../../shared/logger";
import { collectBnCodes, collectPatientListRows } from "../vietmis-crawler/patient-detail";
import { extractPrescriptionListRows, navigateToPrescriptionList } from "../vietmis-crawler/prescriptions";
import { syncOnePatient, syncOnePrescription, type SyncSummary, emptySummary } from "./single";

const SVC = "crawler/migration";

// ── Patient migration ──────────────────────────────────────────────────────────

export type MigratePatientsOpts = {
  limit?:  number;    // cap total patients processed
  codes?:  string[];  // explicit list of codes (overrides limit + list scrape)
};

/**
 * Migrate all patients: collect BN codes from list → sync each one.
 * When opt.codes is provided, skips list scrape and uses those codes directly.
 * createdDateRaw / lastExamDateRaw are populated from the list when available.
 */
export async function runMigratePatients(
  page: Page,
  context: BrowserContext,
  opts: MigratePatientsOpts = {},
): Promise<SyncSummary> {
  let rows: Array<{ code: string; createdDateRaw: string; lastExamDateRaw: string }>;

  if (opts.codes) {
    rows = opts.codes.map((code) => ({ code, createdDateRaw: "", lastExamDateRaw: "" }));
  } else {
    const listRows = await collectPatientListRows(page, opts.limit);
    rows = listRows.map((r) => ({
      code:            r.code,
      createdDateRaw:  r.createdDateRaw,
      lastExamDateRaw: r.lastExamDateRaw,
    }));
  }

  const summary = emptySummary(rows.length);
  for (const row of rows) {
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

// ── Prescription migration ─────────────────────────────────────────────────────

export type MigratePrescriptionsOpts = {
  limit?: number | "all";
};

/**
 * Migrate all prescriptions: scrape list page → sync each one.
 */
export async function runMigratePrescriptions(
  page: Page,
  opts: MigratePrescriptionsOpts = {},
): Promise<SyncSummary> {
  await navigateToPrescriptionList(page);
  const listRows = await extractPrescriptionListRows(page);
  const rows = opts.limit === "all" || opts.limit === undefined
    ? listRows
    : listRows.slice(0, opts.limit);

  const summary = emptySummary(rows.length);
  for (const row of rows) {
    const code = row.prescriptionCode;
    try {
      await syncOnePrescription(page, row);
      summary.passed++;
      logger.info(SVC, `✓ ${code}`);
    } catch (err) {
      summary.failed++;
      summary.errors.push({ code, error: String(err) });
      logger.error(SVC, `✗ ${code}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return summary;
}
