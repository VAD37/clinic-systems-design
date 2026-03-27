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
import { clearDateRange, setMaxPageSize, goToPage, getPageCount, extractTableHeaders, extractTableRows } from "./page-helpers";
import { parseUint } from "./parse-utils";
import type { CrawlerPrescriptionDetail, CrawlerMedicineItem } from "../../shared/schema";

const SVC = "presc-detail";
const LIST_PATH = "/_a1_1-117_14-presc_2-1.html";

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

function parseArgs(): Record<string, string> {
  return Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );
}

function parseLimit(args: Record<string, string>): number | null {
  if (!args.limit) return null;
  const value = Number.parseInt(args.limit, 10);
  if (!Number.isInteger(value) || value <= 0) {
    console.error("[scrape-presc-details] --limit must be a positive integer");
    process.exit(1);
  }
  return value;
}

async function loadCodesFromLiveList(
  page: Page,
  limit?: number,
): Promise<{ headers: string[]; rows: string[][]; codes: string[]; sourceUrl: string }> {
  const sourceUrl = config.vietmis.baseUrl + LIST_PATH;
  await page.goto(sourceUrl, { waitUntil: "networkidle" });
  await clearDateRange(page);
  await page
    .waitForFunction(
      `(function(){var t=document.querySelector("table tbody");return t&&t.querySelectorAll("tr").length>0;})()`,
      { timeout: 10_000 },
    )
    .catch(() => undefined);
  await setMaxPageSize(page, SVC);

  const totalPages = await getPageCount(page);
  const headers = await extractTableHeaders(page);
  logger.info(SVC, `${totalPages} page(s) to scan | headers: ${headers.join(" | ")}`);

  const allRows: string[][] = [];
  const seen = new Set<string>();

  for (let p = 1; p <= totalPages; p++) {
    const t0 = Date.now();
    if (p > 1) await goToPage(page, p);
    const pageRows = await extractTableRows(page);
    let done = false;

    for (const row of pageRows) {
      allRows.push(row);
      for (const cell of row) {
        const match = cell.trim().match(/^(DT\d{9,})$/);  // 9+ digits: YYMMDD(6) + seq(3+)
        if (!match) continue;
        seen.add(match[1]);
        if (limit !== undefined && seen.size >= limit) { done = true; break; }
      }
      if (done) break;
    }

    logger.info(SVC, `Page ${p}/${totalPages}: ${pageRows.length} rows (${Date.now() - t0}ms)`);
    if (done) break;
  }

  return {
    headers,
    rows: allRows,
    codes: limit ? Array.from(seen).slice(0, limit) : Array.from(seen),
    sourceUrl,
  };
}

// ── Detail page scraper ────────────────────────────────────────────────────────

export interface PrescDetail {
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
export async function scrapePrescDetail(page: Page, code: string): Promise<PrescDetail> {
  const url = `${config.vietmis.baseUrl}/presc/${code}`;
  await page.goto(url, { waitUntil: "networkidle" });

  return page.evaluate(new Function("prescCode", `
    var result = { header: {}, medicineRows: [], medicineHeaders: [] };

    // ── 1. Extract header info using 3-column pattern (same as patient page) ──
    // Row structure: <td>Label</td><td>:</td><td>Value</td>
    // OR 6-column rows: label | : | val | label | : | val (two pairs per row)
    var allTables = document.querySelectorAll("table");
    var infoTable = null;
    var medTable = null;

    for (var t = 0; t < allTables.length; t++) {
      var trs = allTables[t].querySelectorAll("tr");
      if (trs.length === 0) continue;

      // Detect info table: rows with 3 or 6 columns where col[1] or col[4] is ":"
      var firstRow = trs[0].querySelectorAll("td, th");
      var colCount = firstRow.length;
      if ((colCount === 3 || colCount === 6) && (firstRow[1] && (firstRow[1].textContent || "").trim() === ":")) {
        infoTable = allTables[t];
        continue;
      }

      // Detect medicine table: has a header row containing "thuốc" or "Mã" or "SL"
      // "Lý do khám" rows are in the info table, not medicine table — excluded here.
      var headerText = trs[0].textContent || "";
      if (/thuốc|Mã|SL|ĐVT|Cách dùng/i.test(headerText)) {
        medTable = allTables[t];
      }
    }

    // Extract key-value pairs from info table
    if (infoTable) {
      var trs = infoTable.querySelectorAll("tr");
      for (var i = 0; i < trs.length; i++) {
        var tds = trs[i].querySelectorAll("td");
        var len = tds.length;
        // 3-column: label | : | value
        if (len === 3) {
          var key = (tds[0].textContent || "").replace(/:/g, "").trim();
          var val = (tds[2].textContent || "").trim();
          if (key) result.header[key] = val;
        }
        // 6-column: label | : | value | label | : | value
        if (len === 6) {
          var k1 = (tds[0].textContent || "").replace(/:/g, "").trim();
          var v1 = (tds[2].textContent || "").trim();
          var k2 = (tds[3].textContent || "").replace(/:/g, "").trim();
          var v2 = (tds[5].textContent || "").trim();
          if (k1) result.header[k1] = v1;
          if (k2) result.header[k2] = v2;
        }
      }
    }

    // ── 2. Extract medicine table ─────────────────────────────────────────────
    // Medicine table has class "print_drugtable". Row format:
    //   <td>1.</td>
    //   <td><div><strong>Name</strong></div><div><strong>Qty</strong> Unit</div><div>Instructions</div></td>
    result.medicineHeaders = ["STT", "Tên thuốc", "SL", "ĐVT", "Cách dùng"];

    var drugTable = document.querySelector("table.print_drugtable");
    if (!drugTable) {
      // Fallback: first non-info table
      for (var t = 0; t < allTables.length; t++) {
        if (allTables[t] !== infoTable) { drugTable = allTables[t]; break; }
      }
    }

    if (drugTable) {
      var medTrs = drugTable.querySelectorAll("tr");
      for (var ri = 0; ri < medTrs.length; ri++) {
        var tds = medTrs[ri].querySelectorAll("td");
        if (tds.length < 2) continue;
        var idx = (tds[0].textContent || "").replace(/\.$/, "").trim();
        var medCell = tds[1];
        // Name: text of first <strong> in the cell
        var strongs = medCell.querySelectorAll("strong");
        var medName = strongs.length > 0 ? (strongs[0].textContent || "").trim() : "";
        // Qty: text of second <strong>
        var qty = strongs.length > 1 ? (strongs[1].textContent || "").trim() : "";
        // Unit: text node immediately after second strong (within same div)
        var unit = "";
        if (strongs.length > 1 && strongs[1].parentNode) {
          var unitText = "";
          var nodes = strongs[1].parentNode.childNodes;
          for (var ni = 0; ni < nodes.length; ni++) {
            if (nodes[ni].nodeType === 3) unitText += nodes[ni].textContent || "";
          }
          unit = unitText.trim();
        }
        // Instructions: text of divs after the first two (third div)
        var divs = medCell.querySelectorAll("div");
        var instructions = divs.length >= 3 ? (divs[divs.length - 1].textContent || "").trim() : "";
        result.medicineRows.push([idx, medName, qty, unit, instructions]);
      }
    }

    return result;
  `) as (code: string) => PrescDetail, code);
}

/**
 * Typed variant of scrapePrescDetail — returns CrawlerPrescriptionDetail.
 *
 * Data source rule (per plan):
 *   This function provides: reasonForVisit, diagnosis, medicines.
 *   The list page is authoritative for: revisitDate, doctorName, createdDate.
 *
 * Medicine fields:
 *   medicineIdRaw — raw "mã thuốc" string
 *   medicineId    — parsed uint via parseUint(), null if not a clean integer
 *   quantity      — parsed uint, null if not parseable
 */
export async function scrapePrescDetailTyped(
  page: Page,
  code: string,
): Promise<CrawlerPrescriptionDetail> {
  const raw = await scrapePrescDetail(page, code);
  const h = raw.header;

  const get = (...keys: string[]): string => {
    for (const k of keys) {
      const found = Object.keys(h).find((hk) => hk.toLowerCase().includes(k.toLowerCase()));
      if (found) return h[found] ?? "";
    }
    return "";
  };

  const reasonForVisit = get("lý do", "ly do", "lý do khám");
  const diagnosis      = get("chẩn đoán", "chan doan", "diagnosis");

  const medicines: CrawlerMedicineItem[] = raw.medicineRows.map((row) => {
    // row: [idx/medIdRaw, name, qty, unit, usage]
    const medIdRaw = row[0] ?? "";
    const name     = row[1] ?? "";
    const qtyRaw   = row[2] ?? "";
    const unit     = row[3] ?? "";
    const usage    = row[4] ?? "";
    return {
      medicineIdRaw: medIdRaw,
      medicineId:    parseUint(medIdRaw),
      name,
      quantity:      parseUint(qtyRaw),
      unit,
      usage,
    };
  });

  return { prescriptionCode: code, reasonForVisit, diagnosis, medicines };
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

// ── Debug (console-only, no Excel) ─────────────────────────────────────────────

/**
 * Print prescription detail to console without writing any file.
 * CLI: npm run crawler -- --action=debug-presc-details --codes=DT260225004
 */
export async function crawlerPrescriptionDetailDebug(): Promise<void> {
  const args = parseArgs();

  const codes: string[] = args.codes
    ? (args.codes as string).split(",").map((c) => c.trim())
    : [];

  if (codes.length === 0) {
    console.error("Usage: --action=debug-presc-details --codes=DT260225004");
    return;
  }

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  for (const code of codes) {
    console.log(`\n${"═".repeat(60)}`);
    console.log(`  ${code}`);
    console.log("═".repeat(60));

    try {
      const detail = await scrapePrescDetail(page, code);
      const rows = flattenPrescDetail(code, detail);

      console.log("\nHeader fields:");
      for (const [k, v] of Object.entries(detail.header)) {
        console.log(`  ${k.padEnd(20)}: ${v}`);
      }

      console.log(`\nMedicine table headers: [${detail.medicineHeaders.join(" | ")}]`);
      console.log(`Medicine rows (${detail.medicineRows.length}):`);
      for (const row of detail.medicineRows) {
        console.log(`  ${row.join(" | ")}`);
      }

      console.log(`\nFlattened rows (${rows.length}):`);
      console.log(`  Columns: ${OUTPUT_HEADERS.join(" | ")}`);
      for (const row of rows) {
        console.log(`  ${row.join(" | ")}`);
      }
    } catch (err) {
      console.error(`  ✗ scrape failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  await closeBrowser();
}

// ── Main ───────────────────────────────────────────────────────────────────────

export async function crawlerPrescriptionDetail(): Promise<void> {
  const start = Date.now();
  const args = parseArgs();
  const limit = parseLimit(args);
  const discoverMode = (args.discover || "auto").toLowerCase();

  let codes: string[] = [];
  let sourceUrlForList = "";

  if (args.codes) {
    codes = (args.codes as string).split(",").map((c) => c.trim());
  } else if (discoverMode === "html" || discoverMode === "auto") {
    const context = await getBrowserContext();
    const page = await getLoggedInPage(context);
    const discovered = await loadCodesFromLiveList(page, limit ?? undefined);
    codes = discovered.codes;
    sourceUrlForList = discovered.sourceUrl;

    if (codes.length > 0) {
      const listName = limit !== null ? `prescriptions-${limit}` : "prescriptions";
      const durationMs = Date.now() - start;
      const listRows = limit !== null ? discovered.rows.slice(0, Math.max(codes.length, 1)) : discovered.rows;
      await writeXlsx(listName, discovered.headers, listRows, {
        sourceUrl: discovered.sourceUrl,
        rowCount: listRows.length,
        durationMs,
        overwrite: true,
      });
      logger.info(SVC, `Saved list snapshot for ID discovery → ${listName}.xlsx`);
    }
    await closeBrowser();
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

  if (limit !== null && codes.length > limit) {
    codes = codes.slice(0, limit);
    logger.info(SVC, `Applied --limit=${limit}`);
  }

  if (codes.length === 0) {
    logger.warn(SVC, "No codes. Use --codes=DT..., --source=exports/prescriptions*.xlsx, or --discover=html");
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
  const outputName = limit !== null ? `prescription-items-${limit}` : "prescription-items";
  const filepath = await writeXlsx(outputName, OUTPUT_HEADERS, allRows, {
    sourceUrl: sourceUrlForList || `${config.vietmis.baseUrl}/presc/{code}`,
    rowCount: allRows.length,
    durationMs,
    overwrite: true,
  });

  logger.info(SVC, `Done: ${allRows.length} medicine rows from ${codes.length} prescriptions → ${path.basename(filepath)}`, { durationMs });
  await closeBrowser();
}
