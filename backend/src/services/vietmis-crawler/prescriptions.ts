/**
 * prescriptions.ts — Scrape the Đơn thuốc (prescription) list page.
 *
 * Page: Khám bệnh › Đơn thuốc (/_a1_1-117_14-presc_2-1.html)
 *
 * Bệnh nhân cell HTML (confirmed from live data):
 *   <b>Test tên ()!@</b> &nbsp; − Mã: BN260225002<br>(Nam - 103)
 *
 * Patient code format: BN + YYMMDD(6 digits) + sequential ID(3+ digits).
 *   BN260225002 = BN + 26(year) + 02(month) + 25(day) + 002(ID)
 *   Total digit count: 9 minimum, unbounded — never hardcode \d{9}.
 *
 * page.evaluate() only EXTRACTS raw data — no validation or filtering.
 * extractPrescriptionListRows() validates prescription codes (DT\d{9,}) and drops
 * rows that don't match — old vietmis records may have names or short numbers as codes.
 *
 * The raw text extractor loses the structure. This file uses Playwright's
 * page.evaluate() to parse the Bệnh nhân cell as HTML, extracting:
 *   name, patientCode, genderRaw, ageRaw
 *
 * Pure scraping functions — Excel/CLI code moved to db-sync/.
 */

import type { Page } from "playwright";
import { parseViDate, parseGenderAge, isValidPrescriptionCode } from "./parse-utils";
import { config } from "../../shared/config";
import {
  setMaxPageSize,
  clearDateRange,
  getPageCount,
  goToPage,
  sortByCreatedDateDesc,
} from "./page-helpers";
import { logger } from "../../shared/logger";
import type { CrawlerPrescriptionListRow } from "../../shared/schema";

const SVC = "prescription-list";
const PRESC_LIST_PATH = "/_a1_1-117_14-presc_2-1.html";

/**
 * Regex used inside the prescription-list cell extractor to pull the patient
 * code from the "Mã:" anchor in the Bệnh nhân cell. Must match the rest of the
 * codebase's patient-code shape: BN + 9-or-more digits (F11 audit).
 *
 * The source string is also embedded in the page.evaluate JS body below — keep
 * the two in sync. Vitest covers PATIENT_CODE_CELL_REGEX directly; the in-page
 * regex is checked end-to-end by integration crawler tests.
 */
export const PATIENT_CODE_CELL_REGEX = /Mã:\s*(BN\d{9,})/;

// ── Navigation helpers ────────────────────────────────────────────────────────

/**
 * Navigate to the prescription list page and wait for it to load.
 * Does NOT clear date filters or change page size — preserves site defaults
 * (last 7 days, newest-updated first).
 * Use this when you want the default view intact (e.g. incremental scan).
 */
export async function goToPrescriptionListPage(page: Page): Promise<void> {
  const url = config.vietmis.baseUrl + PRESC_LIST_PATH;
  logger.info(SVC, `Loading prescription list: ${url}`);
  await page.goto(url, { waitUntil: "networkidle" });
}

/**
 * Navigate to the prescription list page, clear all date filters (show all
 * records), and set the maximum page size.
 * Must be called before extractPrescriptionListRows when the page is not
 * already there and you need the full unfiltered view.
 */
export async function navigateToPrescriptionList(page: Page): Promise<void> {
  await goToPrescriptionListPage(page);
  await clearDateRange(page);
  await setMaxPageSize(page, SVC);
}

// ── Typed row extractor ────────────────────────────────────────────────────────

/**
 * Extract all prescription list rows from the current page as typed structs.
 *
 * Runs inside the browser via page.evaluate so no Playwright imports are needed.
 * The Bệnh nhân cell is parsed as HTML to extract name / code / gender / age.
 */
export async function extractPrescriptionListRows(page: Page): Promise<CrawlerPrescriptionListRow[]> {
  // String.raw prevents template escape processing (\n, \s, \d, \u2013 etc.
  // stay as literal two-char sequences, so new Function() gets valid JS source.
  const raw = await page.evaluate(new Function(String.raw`
    var rows = [];
    var trs = document.querySelectorAll("table tbody tr[data-v]");
    for (var i = 0; i < trs.length; i++) {
      var tr = trs[i];
      var rowId = tr.getAttribute("data-v") || "";
      var tds = tr.querySelectorAll("td");
      if (tds.length < 8) continue;

      // Column order (0-indexed visible data cells after the qv col):
      //   0: qv (expand icon)
      //   1: # (row number)
      //   2: Mã đơn thuốc
      //   3: Bệnh nhân (structured HTML)
      //   4: Chẩn đoán
      //   5: Ngày tái khám
      //   6: Người lập
      //   7: Ngày tạo

      var prescCode   = (tds[2] ? (tds[2].textContent || "") : "").trim();
      var diagnosisEl = tds[4] ? (tds[4].textContent || "").trim() : "";
      var revisitRaw  = tds[5] ? (tds[5].textContent || "").trim() : "";
      var doctorRaw   = tds[6] ? (tds[6].textContent || "").trim() : "";
      var createdRaw  = tds[7] ? (tds[7].textContent || "").trim() : "";

      // ── Parse Bệnh nhân cell (td[3]) ────────────────────────────────────────
      // HTML: <b>Test tên ()!@</b> &nbsp; − Mã: BN260225002<br>(Nam - 103)
      var bCell = tds[3];
      var patientName = "";
      var patientCode = "";
      var genderAgeRaw = "";

      if (bCell) {
        // 1. Name: inner text of <b> tag
        var boldEl = bCell.querySelector("b");
        if (boldEl) patientName = (boldEl.textContent || "").trim();

        // 2. Full cell text (innerText flattens <br> to newlines)
        var cellText = (bCell.innerText || bCell.textContent || "");

        // 3. Patient code — extracted via the structured "Mã:" label in the HTML.
        // Format: <b>Name</b> &nbsp; − Mã: BN260225002<br>
        // The "Mã:" anchor is never part of a patient name, so this is safe.
        // Regex must stay in sync with PATIENT_CODE_CELL_REGEX (BN\d{9,}) — F11.
        var codeMatch = cellText.match(/Mã:\s*(BN\d{9,})/);
        if (codeMatch) patientCode = codeMatch[1];

        // 4. Gender-age: last parenthesized block after <br>
        // innerText gives us newline for <br>
        var lines = cellText.split(/\n/);
        for (var li = lines.length - 1; li >= 0; li--) {
          var line = lines[li].trim();
          if (line.startsWith("(") && line.endsWith(")")) {
            genderAgeRaw = line;
            break;
          }
        }
      }

      // Split genderAgeRaw into genderRaw and ageRaw
      var genderRaw = "";
      var ageRaw = "";
      if (genderAgeRaw) {
        var inner = genderAgeRaw.replace(/^\(|\)$/g, "").trim();
        var parts = inner.split(/\s*[-\u2013]\s*/);
        genderRaw = (parts[0] || "").trim();
        ageRaw    = (parts[1] || "").trim();
      }

      rows.push({
        rowId:            rowId,
        prescriptionCode: prescCode,
        patient: {
          name:        patientName,
          patientCode: patientCode,
          genderRaw:   genderRaw,
          ageRaw:      ageRaw
        },
        diagnosis:      diagnosisEl,
        revisitDateRaw: revisitRaw,
        doctorName:     doctorRaw,
        createdDateRaw: createdRaw,
        createdAt:      null  // filled in JS-side below
      });
    }
    return rows;
  `) as () => CrawlerPrescriptionListRow[]);

  // Filter out rows where prescription_code is not a valid DT code.
  // Old records on vietmis may have malformed codes (patient names, years, etc.).
  const valid   = raw.filter((r) => isValidPrescriptionCode(r.prescriptionCode));
  const skipped = raw.length - valid.length;
  if (skipped > 0) {
    logger.warn(SVC, `Skipped ${skipped} row(s) with invalid prescription codes`, {
      examples: raw
        .filter((r) => !isValidPrescriptionCode(r.prescriptionCode))
        .slice(0, 5)
        .map((r) => r.prescriptionCode),
    });
  }
  return valid;
}

/**
 * Collect prescription list rows across multiple pages.
 *
 * Keeps the list-page interaction model intact: navigate once, set max page size,
 * then click pagination as needed until the requested limit is reached.
 */
export async function collectPrescriptionListRows(
  page: Page,
  limit?: number,
  fromPage?: number,
  toPage?: number,
): Promise<CrawlerPrescriptionListRow[]> {
  await navigateToPrescriptionList(page);

  const totalPages = await getPageCount(page);
  const from = Math.max(1, fromPage ?? 1);
  const to = Math.min(totalPages, toPage ?? totalPages);
  logger.info(SVC, `Prescription list: ${totalPages} total page(s), collecting pages ${from}-${to}`);

  const seen = new Map<string, CrawlerPrescriptionListRow>();

  for (let pageNum = from; pageNum <= to; pageNum++) {
    if (limit && seen.size >= limit) {
      logger.info(SVC, `Reached limit ${limit} at page ${pageNum - 1}, stopping`);
      break;
    }

    if (pageNum > 1) {
      await goToPage(page, pageNum);
    }

    const rows = await extractPrescriptionListRows(page);
    let newCount = 0;

    for (const row of rows) {
      if (seen.has(row.prescriptionCode)) continue;
      seen.set(row.prescriptionCode, row);
      newCount++;
      if (limit && seen.size >= limit) {
        break;
      }
    }

    logger.info(SVC, `Prescription page ${pageNum}/${totalPages}: ${rows.length} row(s), ${newCount} new (total: ${seen.size})`);
  }

  const result = limit ? Array.from(seen.values()).slice(0, limit) : Array.from(seen.values());
  logger.info(SVC, `Total prescription list rows collected: ${result.length}`);
  return result;
}

export type IncrementalPrescriptionCollectOpts = {
  maxPages?: number;
  maxRows?: number;
};

/** Return only DT rows that are newer than the current local max DT code.
 *  Compares numeric suffixes as integers — not lexicographically — so codes with
 *  different digit lengths (e.g. DT2604030001 vs DT260225999) compare correctly. */
export function selectNewPrescriptionRows(
  rows: CrawlerPrescriptionListRow[],
  maxCode: string,
): CrawlerPrescriptionListRow[] {
  if (!maxCode) return rows;
  const maxNum = BigInt(maxCode.slice(2));
  return rows.filter((row) => BigInt(row.prescriptionCode.slice(2)) > maxNum);
}

/**
 * Collect new prescription rows by scanning the prescription list newest-first.
 * Stops when a full page contains no DT code newer than the current local max.
 */
export async function collectIncrementalPrescriptionRows(
  page: Page,
  maxCode: string,
  opts: IncrementalPrescriptionCollectOpts = {},
): Promise<CrawlerPrescriptionListRow[]> {
  await navigateToPrescriptionList(page);
  await sortByCreatedDateDesc(page, SVC);

  const totalPages = await getPageCount(page);
  const maxPages = Math.min(opts.maxPages ?? totalPages, totalPages);
  const seen = new Map<string, CrawlerPrescriptionListRow>();

  logger.info(SVC, `Incremental prescription scan: maxCode="${maxCode}", pages=${maxPages}/${totalPages}`);

  for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
    if (pageNum > 1) {
      await goToPage(page, pageNum);
    }

    const rows = await extractPrescriptionListRows(page);
    const newRows = selectNewPrescriptionRows(rows, maxCode);

    for (const row of newRows) {
      if (!seen.has(row.prescriptionCode)) {
        seen.set(row.prescriptionCode, row);
      }
      if (opts.maxRows && seen.size >= opts.maxRows) {
        logger.warn(SVC, `Incremental prescription cap reached at ${opts.maxRows} row(s)`);
        return Array.from(seen.values());
      }
    }

    logger.info(SVC, `Prescription page ${pageNum}/${totalPages}: ${rows.length} row(s), ${newRows.length} new`);

    if (rows.length > 0 && newRows.length === 0) {
      logger.info(SVC, `Prescription page ${pageNum} contains no new DT rows — stopping early`);
      break;
    }
  }

  return Array.from(seen.values());
}

// ── Convert to Excel row ──────────────────────────────────────────────────────

export function toExcelRow(r: CrawlerPrescriptionListRow, index: number): string[] {
  const { genderRaw, age } = parseGenderAge(`(${r.patient.genderRaw} - ${r.patient.ageRaw})`);
  const createdAt = parseViDate(r.createdDateRaw);
  return [
    String(index + 1),
    r.prescriptionCode,
    r.patient.name,
    r.patient.patientCode,
    genderRaw,
    age !== null ? String(age) : "",
    r.diagnosis,
    r.revisitDateRaw,
    r.doctorName,
    r.createdDateRaw,
    createdAt !== null ? createdAt.toISOString() : "",
  ];
}
