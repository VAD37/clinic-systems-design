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
import { collectPrescriptionListRows } from "../vietmis-crawler/prescriptions";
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
  concurrency?: number;
};

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const currentIndex = index;
      index++;
      if (currentIndex >= items.length) {
        return;
      }
      await worker(items[currentIndex]!);
    }
  }));
}

/**
 * Migrate all prescriptions: scrape list page → sync each one.
 */
export async function runMigratePrescriptions(
  page: Page,
  opts: MigratePrescriptionsOpts = {},
): Promise<SyncSummary> {
  const rows = await collectPrescriptionListRows(
    page,
    opts.limit === "all" ? undefined : opts.limit,
  );
  const concurrency = Math.max(1, opts.concurrency ?? 6);

  const summary = emptySummary(rows.length);

  logger.info(SVC, `Migrating ${rows.length} prescriptions with GET detail fetch and concurrency=${concurrency}`);

  await runWithConcurrency(rows, concurrency, async (row) => {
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
  });

  return summary;
}
