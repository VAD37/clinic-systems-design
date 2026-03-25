/**
 * prescription-detail.ts — Scrape prescription detail pages via GET /presc/{code}.
 *
 * For each prescription, the detail page contains:
 *   HEADER: prescriptionID, patient name, phone, doctor, created date, diagnosis, revisit date
 *   TABLE:  one row per medicine — Mã thuốc | Tên thuốc | SL | ĐVT | Cách dùng
 *
 * Output mirrors the XLS sample format (same prescription ID repeated per medicine row):
 *   Mã đơn thuốc | Bệnh nhân | Phone | Ngày tái khám | Người lập | Ngày tạo
 *   | Chẩn đoán | Mã thuốc | Tên thuốc | SL | ĐVT | Cách dùng
 *
 * Input: codes from CLI, or auto-loaded from the latest prescriptions or examlist export.
 * Output: backend/exports/prescription-items-{timestamp}.xlsx
 *
 * CLI:
 *   npm run crawler -- --action=scrape-presc-details --codes=DT260323001,DT260323002
 *   npm run crawler -- --action=scrape-presc-details --source=exports/prescriptions-*.xlsx
 *   npm run crawler -- --action=scrape-presc-details  (auto-finds latest prescriptions export)
 */

import fs from "fs/promises";
import path from "path";
import ExcelJS from "exceljs";
import type { Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { writeXlsx } from "./xlsx-writer";

const SVC = "presc-detail";

// Output columns (matches the XLS sample format)
const OUTPUT_HEADERS = [
  "Mã đơn thuốc", "Bệnh nhân", "Phone",
  "Ngày tái khám", "Người lập", "Ngày tạo", "Chẩn đoán",
  "Mã thuốc", "Tên thuốc", "SL", "ĐVT", "Cách dùng",
];

// ── Code loading ───────────────────────────────────────────────────────────────

async function loadCodesFromExcel(filePath: string): Promise<string[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const ws = wb.getWorksheet("Data") || wb.worksheets[0];
  if (!ws) return [];

  const codes: string[] = [];
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    row.eachCell((cell) => {
      const val = String(cell.value || "").trim();
      if (val.startsWith("DT") && !codes.includes(val)) codes.push(val);
    });
  });
  return codes;
}

async function findLatestExport(prefix: string): Promise<string | null> {
  const dir = path.resolve("exports");
  try {
    const files = await fs.readdir(dir);
    const match = files.filter((f) => f.startsWith(prefix) && f.endsWith(".xlsx")).sort().reverse();
    return match[0] ? path.join(dir, match[0]) : null;
  } catch { return null; }
}

// ── Detail page scraper ────────────────────────────────────────────────────────

interface PrescDetail {
  header: Record<string, string>;   // name → value pairs from the info section
  medicineRows: string[][];          // each medicine as a row of text cells
  medicineHeaders: string[];         // column headers for the medicine table
}

/**
 * Scrape a single /presc/{code} detail page.
 *
 * The page has two parts:
 *   1. Info section: key-value pairs (patient name, phone, dates, diagnosis)
 *   2. Medicine table: one row per drug
 *
 * Because we don't know the exact HTML structure until runtime, this uses a
 * broad extraction that captures all visible text from labelled elements and
 * all table data.
 */
async function scrapePrescDetail(page: Page, code: string): Promise<PrescDetail> {
  const url = `${config.vietmis.baseUrl}/presc/${code}`;
  await page.goto(url, { waitUntil: "networkidle" });

  return page.evaluate(new Function("prescCode", `
    var result = { header: {}, medicineRows: [], medicineHeaders: [] };

    // ── 1. Extract header key-value info ──────────────────────────────────────
    // Try common patterns: <label>Key</label><span>Value</span>, dt/dd, th/td pairs in info tables

    // Pattern A: rows with exactly 2 cells where first cell is a label (ends with ':')
    var allTables = document.querySelectorAll("table");
    var infoTable = null;
    var dataTable = null;
    var maxDataRows = 0;

    for (var t = 0; t < allTables.length; t++) {
      var trs = allTables[t].querySelectorAll("tr");
      if (trs.length === 0) continue;
      var firstTds = trs[0].querySelectorAll("td, th");
      if (firstTds.length === 2 && trs.length < 15) {
        // Likely a 2-column info table
        infoTable = allTables[t];
      }
      if (trs.length > maxDataRows) {
        maxDataRows = trs.length;
        dataTable = allTables[t];
      }
    }

    // Extract info from 2-column table (key/value pairs)
    if (infoTable) {
      var trs = infoTable.querySelectorAll("tr");
      for (var i = 0; i < trs.length; i++) {
        var tds = trs[i].querySelectorAll("td, th");
        if (tds.length >= 2) {
          var key = (tds[0].textContent || "").replace(/:/g, "").trim();
          var val = (tds[1].textContent || "").trim();
          if (key) result.header[key] = val;
        }
      }
    }

    // Pattern B: look for phone in any element containing SĐT/ĐT/Điện thoại label
    var allText = document.body.innerText || "";
    var phonePatterns = [
      /(?:SĐT|ĐT|Điện thoại|Phone|Tel)[:\\s]+([0-9][0-9\\s\\-\\.]{7,14})/i,
      /\\b(0[3-9][0-9]{8})\\b/,
    ];
    for (var pi = 0; pi < phonePatterns.length; pi++) {
      var m = allText.match(phonePatterns[pi]);
      if (m && !result.header["Phone"]) {
        result.header["Phone"] = m[1].replace(/\\s+/g, "").trim();
        break;
      }
    }

    // Pattern C: scan all visible label-like elements for key/value proximity
    var labelEls = document.querySelectorAll("label, .lbl, [class*='label'], [class*='title'], strong, b");
    for (var li = 0; li < labelEls.length; li++) {
      var txt = (labelEls[li].textContent || "").replace(/:/g, "").trim();
      var next = labelEls[li].nextElementSibling || labelEls[li].parentElement && labelEls[li].parentElement.nextElementSibling;
      if (txt && next && !result.header[txt]) {
        var val = (next.textContent || "").trim();
        if (val && val !== txt) result.header[txt] = val;
      }
    }

    // ── 2. Extract medicine table ─────────────────────────────────────────────
    if (dataTable && dataTable !== infoTable) {
      var trs = dataTable.querySelectorAll("tr");
      if (trs.length >= 2) {
        var headerCells = trs[0].querySelectorAll("th, td");
        for (var hi = 0; hi < headerCells.length; hi++) {
          result.medicineHeaders.push((headerCells[hi].textContent || "").trim());
        }
        for (var ri = 1; ri < trs.length; ri++) {
          var tds = trs[ri].querySelectorAll("td");
          if (tds.length < 2) continue;
          var row = [];
          for (var ci = 0; ci < tds.length; ci++) row.push((tds[ci].textContent || "").trim());
          result.medicineRows.push(row);
        }
      }
    }

    return result;
  `) as (code: string) => PrescDetail, code);
}

/** Map a PrescDetail into flat output rows matching OUTPUT_HEADERS */
function flattenPrescDetail(code: string, detail: PrescDetail): string[][] {
  const h = detail.header;

  // Helper to look up a value by partial key match (Vietnamese field names vary)
  const get = (...keys: string[]) => {
    for (const k of keys) {
      const found = Object.keys(h).find((hk) => hk.toLowerCase().includes(k.toLowerCase()));
      if (found) return h[found];
    }
    return "";
  };

  const phone = h["Phone"] || get("điện thoại", "sđt", "dt", "phone", "tel");
  const patientName = get("bệnh nhân", "họ tên", "tên", "patient");
  const revisitDate = get("tái khám", "ngày tái", "revisit");
  const doctor = get("bác sĩ", "người lập", "bs", "doctor");
  const createdDate = get("ngày tạo", "ngày lập", "ngày", "created");
  const diagnosis = get("chẩn đoán", "chan doan", "diagnosis");

  if (detail.medicineRows.length === 0) {
    // No medicine table found — output a single summary row
    return [[code, patientName, phone, revisitDate, doctor, createdDate, diagnosis, "", "", "", "", ""]];
  }

  return detail.medicineRows.map((medRow) => {
    const [medId, medName, qty, unit, usage] = [
      medRow[0] || "",
      medRow[1] || "",
      medRow[2] || "",
      medRow[3] || "",
      medRow[4] || "",
    ];
    return [code, patientName, phone, revisitDate, doctor, createdDate, diagnosis, medId, medName, qty, unit, usage];
  });
}

// ── Main ───────────────────────────────────────────────────────────────────────

export async function crawlerPrescriptionDetail(): Promise<void> {
  const start = Date.now();

  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );

  let codes: string[] = [];

  if (args.codes) {
    codes = (args.codes as string).split(",").map((c) => c.trim());
  } else if (args.source) {
    codes = await loadCodesFromExcel(args.source as string);
    logger.info(SVC, `Loaded ${codes.length} codes from ${args.source}`);
  } else {
    // Auto-find latest prescriptions or examlist export
    const latest = await findLatestExport("prescriptions-") || await findLatestExport("examlist-");
    if (latest) {
      logger.info(SVC, `Auto-loading codes from ${path.basename(latest)}`);
      codes = await loadCodesFromExcel(latest);
    }
  }

  if (codes.length === 0) {
    logger.warn(SVC, "No codes. Use --codes=DT... or --source=exports/prescriptions-*.xlsx");
    return;
  }

  logger.info(SVC, `Scraping ${codes.length} prescription detail pages...`);

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  const allRows: string[][] = [];

  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    const t0 = Date.now();

    try {
      const detail = await scrapePrescDetail(page, code);
      const rows = flattenPrescDetail(code, detail);
      allRows.push(...rows);

      const dur = Date.now() - t0;
      logger.info(SVC, `${i + 1}/${codes.length} ${code}: ${rows.length} medicine(s) (${dur}ms)`);
    } catch (err) {
      logger.error(SVC, `Failed: ${code}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (allRows.length === 0) {
    logger.warn(SVC, "No items found");
    await closeBrowser();
    return;
  }

  const durationMs = Date.now() - start;
  const filepath = await writeXlsx("prescription-items", OUTPUT_HEADERS, allRows, {
    sourceUrl: `${config.vietmis.baseUrl}/presc/{code}`,
    rowCount: allRows.length,
    durationMs,
    overwrite: true,
  });

  logger.info(SVC, `Done: ${allRows.length} medicine rows from ${codes.length} prescriptions → ${path.basename(filepath)}`, { durationMs });
  await closeBrowser();
}
