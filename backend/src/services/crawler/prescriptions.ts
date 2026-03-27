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
 *   Total: BN\d{9,} — 9+ digits. May grow when sequential ID exceeds 999.
 *
 * page.evaluate() only EXTRACTS raw data — no validation or filtering.
 * Validation (format check, ambiguity detection) happens in TypeScript callers.
 *
 * The raw text extractor loses the structure. This file uses Playwright's
 * page.evaluate() to parse the Bệnh nhân cell as HTML, extracting:
 *   name, patientCode, genderRaw, ageRaw
 *
 * Output: exports/prescriptions{-p4-p7}.xlsx
 *
 * CLI: npm run crawler -- --action=scrape-prescriptions [--from-page=N] [--to-page=M] [--limit=N]
 */

import type { Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { writeXlsx } from "./xlsx-writer";
import { clearDateRange, setMaxPageSize, getPageCount, goToPage } from "./page-helpers";
import { parseViDateToUnix, parseGenderAge } from "./parse-utils";
import type { CrawlerPrescriptionListRow } from "../../shared/schema";

const SVC = "prescriptions";
const PAGE_PATH = "/_a1_1-117_14-presc_2-1.html";

const OUTPUT_HEADERS = [
  "#", "Mã đơn thuốc", "Tên bệnh nhân", "Mã bệnh nhân",
  "Giới tính", "Tuổi", "Chẩn đoán", "Ngày tái khám",
  "Người lập", "Ngày tạo (raw)", "Ngày tạo (unix)",
];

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
  return page.evaluate(new Function(String.raw`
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
        var codeMatch = cellText.match(/Mã:\s*(BN\d+)/);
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
        createdAtUnix:  null  // filled in JS-side below
      });
    }
    return rows;
  `) as () => CrawlerPrescriptionListRow[]);
}

// ── Convert to Excel row ──────────────────────────────────────────────────────

function toExcelRow(r: CrawlerPrescriptionListRow, index: number): string[] {
  const { genderRaw, age } = parseGenderAge(`(${r.patient.genderRaw} - ${r.patient.ageRaw})`);
  const createdAtUnix = parseViDateToUnix(r.createdDateRaw);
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
    createdAtUnix !== null ? String(createdAtUnix) : "",
  ];
}

// ── Arg parser ────────────────────────────────────────────────────────────────

function parseArgs(): Record<string, string> {
  return Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );
}

// ── Main export action ────────────────────────────────────────────────────────

export async function crawlerScrapePrescritions(): Promise<void> {
  const start = Date.now();
  const args  = parseArgs();

  const limit    = args.limit    ? Number.parseInt(args.limit,    10) : null;
  const fromPage = args["from-page"] ? Number.parseInt(args["from-page"], 10) : undefined;
  const toPage   = args["to-page"]   ? Number.parseInt(args["to-page"],   10) : undefined;

  if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
    console.error("[scrape-prescriptions] --limit must be a positive integer");
    process.exit(1);
  }

  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  // Navigate and set up filters / page size
  const url = config.vietmis.baseUrl + PAGE_PATH;
  await page.goto(url, { waitUntil: "networkidle" });
  await clearDateRange(page);
  await setMaxPageSize(page, SVC);

  const totalPages = await getPageCount(page);
  const from = Math.max(1, fromPage ?? 1);
  const to   = Math.min(totalPages, toPage ?? totalPages);

  logger.info(SVC, `${totalPages} total page(s), scraping pages ${from}–${to}`);

  const allRows: CrawlerPrescriptionListRow[] = [];

  for (let p = from; p <= to; p++) {
    if (limit !== null && allRows.length >= limit) {
      logger.info(SVC, `Reached limit ${limit} at page ${p - 1}, stopping`);
      break;
    }
    const t0 = Date.now();
    if (p > 1) await goToPage(page, p);
    const rows = await extractPrescriptionListRows(page);
    allRows.push(...rows);
    logger.info(SVC, `Page ${p}/${totalPages}: ${rows.length} rows (${Date.now() - t0}ms)`);
  }

  const outputRows = limit !== null ? allRows.slice(0, limit) : allRows;

  // Build output filename
  const pageTag  = (fromPage !== undefined || toPage !== undefined)
    ? `-p${from}-p${to}` : "";
  const limitTag = limit !== null ? `-${limit}` : "";
  const outputName = args.output ?? `prescriptions${pageTag}${limitTag}`;

  const excelRows  = outputRows.map((r, i) => toExcelRow(r, i));
  const durationMs = Date.now() - start;

  const filepath = await writeXlsx(outputName, OUTPUT_HEADERS, excelRows, {
    sourceUrl: url,
    rowCount:  outputRows.length,
    durationMs,
    overwrite: true,
  });

  logger.info(SVC, `Done: ${outputRows.length} rows → ${filepath}`, { durationMs });
  await closeBrowser();
}
