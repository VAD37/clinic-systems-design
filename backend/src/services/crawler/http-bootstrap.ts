/**
 * http-bootstrap.ts — HTTP-only "crawl from the beginning" orchestration.
 *
 * Discovers patients + prescriptions by draining the vietmis prescription list
 * over plain authenticated HTTP (no Playwright / Chromium), then syncs each
 * distinct code through the SAME idempotent db-sync upserts the 5-min
 * incremental refresh uses (`writeOnePatientProfile` / `writeOnePrescription`).
 * Because those writers are `ON CONFLICT (patient_code)/(prescription_code)`
 * upserts, re-running this bootstrap on the same data produces no duplicates and
 * re-inserts any hard-deleted row — which is exactly what the dev idempotency
 * harness needs, without a browser and without touching prod.
 *
 * Patient image / attached-file downloads run over HTTP too (they are plain
 * cookie-authenticated URLs) when the caller injects a `syncPatient` that calls
 * `syncPatientFilesHttp` — the CLI wiring in `crawler/index.ts` does exactly
 * that, so a bootstrap fully populates MinIO without a browser.
 *
 * Deliberately OUT of scope (kept on the browser path):
 *   - patient-list scout enumeration — patients are discovered ONLY via the
 *     prescription list, so a patient with no prescription is not seen here.
 *
 * The orchestration takes its dependencies injected (not hard-imported) so it is
 * unit-testable with a fake client + fake sync helpers — no network, no DB.
 */

import type { CrawlerPrescriptionListRow } from "../../shared/schema";
import type { ActivityItem } from "../vietmis-crawler/activities";
import type { ActivityTab } from "../vietmis-http";
import { logger } from "../../shared/logger";

const SVC = "crawler/http-bootstrap";

// Drain-all page budget. scanPrescriptionListPages halts earlier on the first
// empty page, so this only caps an otherwise unbounded from-scratch drain;
// opts.maxPages (when given) overrides it.
const DRAIN_ALL_MAX_PAGES = 10_000;

export interface HttpBootstrapLogger {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}

/**
 * The minimal slice of the vietmis-http client this orchestration needs — kept
 * structural so unit tests inject a fake without a session/browser/network.
 * `createVietmisClient()` (VietmisClient) satisfies it.
 */
export interface HttpBootstrapClient {
  /**
   * A withReauth-wrapped data method, called ONCE before the scan to
   * validate/refresh the session. `scanPrescriptionListPages` is deliberately
   * NOT withReauth-wrapped (its onPage runs side effects a whole-op retry would
   * double-fire), so on a stale-but-present __s__ cookie the first list-page GET
   * returns the login page → uncaught VietmisAuthError aborts the whole bootstrap
   * with 0 rows and never self-heals. Running getActivities first triggers the
   * single re-login, exactly as incremental-prescription-refresh does. The
   * returned activity items are unused here (the bootstrap drains every page).
   */
  getActivities(tab?: ActivityTab): Promise<ActivityItem[]>;
  scanPrescriptionListPages(
    onPage: (rows: CrawlerPrescriptionListRow[], pageNum: number) => Promise<boolean>,
    opts?: { maxPages?: number; allDates?: boolean },
  ): Promise<void>;
}

export interface HttpBootstrapDeps {
  client: HttpBootstrapClient;
  /**
   * Fetch + upsert one prescription over HTTP through the existing idempotent
   * db-sync writer (same path as the 5-min incremental refresh). Takes the full
   * list row because `upsertVietmisPrescription` needs its fields (patient code,
   * rowId, diagnosis, dates, doctor).
   */
  syncPrescription: (row: CrawlerPrescriptionListRow) => Promise<void>;
  /**
   * Fetch + upsert one patient over HTTP. The CLI wiring also syncs the
   * patient's image + attached files to MinIO here (via `syncPatientFilesHttp`)
   * — all browser-free. Optional so the pure orchestration can be exercised
   * without it.
   */
  syncPatient?: (code: string) => Promise<void>;
  logger?: HttpBootstrapLogger;
}

export interface HttpBootstrapOptions {
  /** Cap the prescription-list drain to this many pages. Omit to drain all. */
  maxPages?: number;
}

export interface HttpBootstrapResult {
  /** Total prescription-list rows encountered while draining (raw, pre-dedup). */
  prescriptionsSeen: number;
  patientsSynced: number;
  prescriptionsSynced: number;
  failures: number;
}

/**
 * Drain the prescription list, then sync each distinct patient + prescription
 * through the injected (idempotent) sync helpers. One failing code is counted
 * and logged but never aborts the batch. Iteration is deterministic (codes are
 * sorted) so a re-run visits the same order.
 */
export async function runHttpBootstrap(
  deps: HttpBootstrapDeps,
  opts: HttpBootstrapOptions = {},
): Promise<HttpBootstrapResult> {
  const log: HttpBootstrapLogger = deps.logger ?? {
    info: (m, meta) => logger.info(SVC, m, meta),
    warn: (m, meta) => logger.warn(SVC, m, meta),
  };

  const maxPages = opts.maxPages ?? DRAIN_ALL_MAX_PAGES;

  // ── Phase 1: drain the prescription list (HTTP only, never early-stop) ───────
  // A from-scratch bootstrap wants EVERY page, so onPage always returns false;
  // the scan stops naturally on the first empty page or at the maxPages cap.
  const rowsByCode = new Map<string, CrawlerPrescriptionListRow>();
  const patientCodes = new Set<string>();
  let prescriptionsSeen = 0;

  // Validate/refresh the session BEFORE the un-wrapped scan. getActivities is
  // withReauth-wrapped, so a stale-but-present __s__ cookie triggers a single
  // re-login here and the scan below then runs against a valid session. Without
  // this, the first list-page GET on a stale cookie returns the login page →
  // uncaught VietmisAuthError aborts the bootstrap with 0 rows and never
  // self-heals (mirrors incremental-prescription-refresh's pre-scan getActivities).
  await deps.client.getActivities(1);

  // allDates: switch the list off its default ~5-day window to the FULL history
  // (wide date search + max page size). Without this a "from scratch" bootstrap
  // only ever sees the most recent ~week of prescriptions.
  await deps.client.scanPrescriptionListPages(
    async (rows, pageNum) => {
      prescriptionsSeen += rows.length;
      for (const r of rows) {
        if (!rowsByCode.has(r.prescriptionCode)) rowsByCode.set(r.prescriptionCode, r);
        const code = r.patient.patientCode;
        if (code) patientCodes.add(code);
      }
      log.info(`drained page ${pageNum}: ${rows.length} row(s)`, { seen: prescriptionsSeen });
      return false;
    },
    { maxPages, allDates: true },
  );

  // Deterministic iteration — sort the distinct codes so a re-run visits them in
  // the same order (the idempotent upserts make the resulting DB identical
  // regardless, but a stable order keeps logs/diagnostics reproducible).
  const sortedPatientCodes = Array.from(patientCodes).sort();
  const sortedPrescriptionCodes = Array.from(rowsByCode.keys()).sort();

  log.info("drain complete", {
    prescriptionsSeen,
    distinctPatients: sortedPatientCodes.length,
    distinctPrescriptions: sortedPrescriptionCodes.length,
  });

  let patientsSynced = 0;
  let prescriptionsSynced = 0;
  let failures = 0;

  // ── Phase 2a: sync patients first (clients + vietmis_patients FK must exist
  // before their prescriptions). Distinct patient codes → synced once each. ────
  const syncPatient = deps.syncPatient;
  if (syncPatient) {
    for (const code of sortedPatientCodes) {
      try {
        await syncPatient(code);
        patientsSynced++;
        log.info(`patient synced: ${code}`);
      } catch (err) {
        failures++;
        log.warn(`patient sync failed: ${code}`, { err: String(err) });
      }
    }
  }

  // ── Phase 2b: sync prescriptions through the idempotent upserts ──────────────
  for (const code of sortedPrescriptionCodes) {
    const row = rowsByCode.get(code);
    if (!row) continue; // unreachable — keys came from the same map
    try {
      await deps.syncPrescription(row);
      prescriptionsSynced++;
      log.info(`prescription synced: ${code}`);
    } catch (err) {
      failures++;
      log.warn(`prescription sync failed: ${code}`, { err: String(err) });
    }
  }

  const result: HttpBootstrapResult = {
    prescriptionsSeen,
    patientsSynced,
    prescriptionsSynced,
    failures,
  };
  log.info("http-bootstrap complete", { ...result });
  return result;
}
