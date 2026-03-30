import { getBrowserContext, closeBrowser } from "../vietmis-crawler/browser";
import { getLoggedInPage } from "../vietmis-crawler/auth";
import { collectPatientListRows } from "../vietmis-crawler/patient-detail";
import { syncOnePatient } from "../crawler/single";
import { detectPatientFreshnessMismatch } from "../crawler/patient-freshness";
import { getPatientFreshnessSnapshot } from "../db-sync/upsert-patients";
import { logger } from "../../shared/logger";
import type { PatientFreshnessSnapshot } from "../../shared/schema";
import type { PatientFreshnessListRow, PatientFreshnessMismatch } from "../crawler/patient-freshness";

const SVC = "cron-patient-mismatch-refresh";

export type PatientMismatchRefreshOpts = {
  maxPages?: number;
};

export type PatientMismatchCandidate = {
  row: PatientFreshnessListRow;
  mismatch: PatientFreshnessMismatch;
};

export type PatientFreshnessSnapshotReader = (
  patientCode: string,
) => Promise<PatientFreshnessSnapshot | null>;

export type PatientMismatchRefreshSummary = {
  collectedRows: number;
  mismatchedPatients: number;
  refreshedPatients: number;
  failed: number;
  stoppedReason: string | null;
};

export async function scanPatientMismatches(
  rows: PatientFreshnessListRow[],
  readSnapshot: PatientFreshnessSnapshotReader,
  onMismatch: (candidate: PatientMismatchCandidate) => Promise<void> | void,
): Promise<number> {
  let mismatchedPatients = 0;

  for (const row of rows) {
    const snapshot = await readSnapshot(row.code);
    const mismatch = detectPatientFreshnessMismatch(row, snapshot);
    if (!mismatch.needsRefresh) {
      continue;
    }

    mismatchedPatients++;
    await onMismatch({ row, mismatch });
  }

  return mismatchedPatients;
}

export async function runPatientMismatchRefresh(
  opts: PatientMismatchRefreshOpts = {},
): Promise<PatientMismatchRefreshSummary> {
  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  const summary: PatientMismatchRefreshSummary = {
    collectedRows: 0,
    mismatchedPatients: 0,
    refreshedPatients: 0,
    failed: 0,
    stoppedReason: null,
  };

  try {
    const rows = await collectPatientListRows(page, undefined, 1, opts.maxPages);
    summary.collectedRows = rows.length;

    summary.mismatchedPatients = await scanPatientMismatches(
      rows,
      getPatientFreshnessSnapshot,
      async ({ row, mismatch }) => {
      try {
        await syncOnePatient(page, context, row.code, {
          createdDateRaw: row.createdDateRaw,
          lastExamDateRaw: row.lastExamDateRaw,
        });
        summary.refreshedPatients++;
        logger.info(SVC, `Mismatch refresh ✓ ${row.code}`, { reasons: mismatch.reasons });
      } catch (err) {
        summary.failed++;
        logger.error(SVC, `Mismatch refresh failed for ${row.code}`, {
          err: String(err),
          reasons: mismatch.reasons,
        });
      }
      },
    );

    logger.info(SVC, "Patient mismatch refresh complete", summary);
    return summary;
  } finally {
    await closeBrowser();
  }
}