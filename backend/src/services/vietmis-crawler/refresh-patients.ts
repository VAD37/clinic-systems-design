/**
 * refresh-patients.ts — Incremental patient sync.
 *
 * Algorithm:
 *   1. Query DB for the highest patient_code (lexicographic max = newest patient ID)
 *   2. Parse --days (default 3) → compute cutoff date for re-checking recent patients
 *   3. Open patient list → sort by "Ngày tạo" descending (click header twice)
 *   4. Scrape list rows page-by-page, stopping early when all rows on a page are
 *      both older than our DB max AND older than the refresh cutoff
 *   5. Partition collected rows:
 *        new_patients    — patient_code > max_code (never in DB)
 *        recent_patients — code date >= cutoff AND code <= max_code (re-check updates)
 *
 * Pure scraping functions — DB/MinIO operations moved to db-sync/.
 */

import type { Page } from "playwright";
import { logger }                          from "../../shared/logger";
import type { PatientListRow } from "./patient-detail";
import {
  extractTableHeaders,
  extractTableRows,
  clearDateRange,
  setMaxPageSize,
  getPageCount,
  goToPage,
} from "./page-helpers";
import { config } from "../../shared/config";

const SVC      = "refresh-patients";
const LIST_PATH = "/_a1_1-117_14-patient_2-1.html";

// ── Patient code ↔ date helpers ───────────────────────────────────────────────

/** BN260225002 → 2026-02-25 (returns null if code doesn't match expected format) */
export function codeToDate(code: string): Date | null {
  const m = code.match(/^BN(\d{2})(\d{2})(\d{2})\d+$/);
  if (!m) return null;
  const [, yy, mm, dd] = m;
  return new Date(`20${yy}-${mm}-${dd}`);
}

/** Date → "YYMMDD" prefix string for lexicographic comparison with patient codes */
export function dateToBnPrefix(d: Date): string {
  const yy = String(d.getFullYear()).slice(2);
  const mm  = String(d.getMonth() + 1).padStart(2, "0");
  const dd  = String(d.getDate()).padStart(2, "0");
  return `BN${yy}${mm}${dd}`;
}

// ── Sort patient list by "Ngày tạo" descending ────────────────────────────────

export async function sortByCreatedDateDesc(page: Page): Promise<void> {
  const clickHeader = async (): Promise<boolean> =>
    page.evaluate(() => {
      const ths = Array.from(document.querySelectorAll("th, .dm_col_header"));
      for (const th of ths) {
        if ((th.textContent || "").includes("Ngày tạo")) {
          const link = th.querySelector("a, input[type=button], button");
          if (link) { (link as HTMLElement).click(); return true; }
          (th as HTMLElement).click();
          return true;
        }
      }
      return false;
    });

  // First click (ascending)
  const ok1 = await clickHeader();
  if (!ok1) {
    logger.warn(SVC, '"Ngày tạo" sort header not found — list may not be sorted');
    return;
  }
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(500);

  // Second click (descending — newest first)
  await clickHeader();
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(500);

  logger.info(SVC, 'Sorted by "Ngày tạo" descending');
}

// ── Collect rows with early stop ──────────────────────────────────────────────

export async function collectRefreshRows(
  page: Page,
  maxCode: string,
  cutoffPrefix: string,
): Promise<PatientListRow[]> {
  // Navigate and setup
  await page.goto(config.vietmis.baseUrl + LIST_PATH, { waitUntil: "networkidle" });
  await clearDateRange(page);
  await setMaxPageSize(page, SVC);
  await sortByCreatedDateDesc(page);
  // Extra wait: sort triggers ASP.NET postback; give the new DOM time to settle
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(800);

  const totalPages = await getPageCount(page);
  logger.info(SVC, `Patient list: ${totalPages} page(s), scanning for new/recent patients`);

  const headers    = await extractTableHeaders(page);
  const createdIdx = headers.findIndex((h: string) => h.includes("Ngày tạo"));
  const examIdx    = headers.findIndex((h: string) => h.includes("Ngày khám"));

  const collected: PatientListRow[] = [];

  for (let p = 1; p <= totalPages; p++) {
    if (p > 1) await goToPage(page, p);

    const rows = await extractTableRows(page);
    let pageHasRelevant = false;

    for (const row of rows) {
      const code = row.find((c: string) => /^BN\d+$/.test(c.trim()))?.trim() ?? "";
      if (!code) continue;

      const isNew    = code > maxCode;
      const isRecent = code <= maxCode && code >= cutoffPrefix;

      if (isNew || isRecent) {
        pageHasRelevant = true;
        collected.push({
          code,
          createdDateRaw:  createdIdx >= 0 ? (row[createdIdx] ?? "").trim() : "",
          lastExamDateRaw: examIdx    >= 0 ? (row[examIdx]    ?? "").trim() : "",
        });
      }
    }

    logger.info(SVC, `Page ${p}/${totalPages}: ${rows.length} rows, ${collected.length} relevant so far`);

    // Early stop: if no row on this page was new or recent, all subsequent pages
    // are even older → stop scanning
    if (!pageHasRelevant) {
      logger.info(SVC, `Page ${p} has no new/recent patients — stopping early`);
      break;
    }
  }

  return collected;
}
