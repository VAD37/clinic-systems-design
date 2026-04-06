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

import { load } from "cheerio";
import type { Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { parseUint } from "./parse-utils";
import type { CrawlerPrescriptionDetail, CrawlerMedicineItem } from "../../shared/schema";

const SVC = "presc-detail";

// Output columns (matches the XLS sample format)
const OUTPUT_HEADERS = [
  "Mã đơn thuốc", "Bệnh nhân", "Phone",
  "Ngày tái khám", "Người lập", "Ngày tạo", "Chẩn đoán",
  "Mã thuốc", "Tên thuốc", "SL", "ĐVT", "Cách dùng",
];

function parseArgs(): Record<string, string> {
  return Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );
}

// ── Detail page scraper ────────────────────────────────────────────────────────

export interface PrescDetail {
  header: Record<string, string>;   // name → value pairs from the info section
  medicineRows: string[][];          // each medicine as a row of text cells
  medicineHeaders: string[];         // column headers for the medicine table
}

function isLikelyLoginHtml(html: string): boolean {
  const lowered = html.toLowerCase();
  return (
    lowered.includes("a_login_username") ||
    lowered.includes("a_login_password") ||
    lowered.includes("quên mật khẩu") ||
    lowered.includes("forgot password") ||
    lowered.includes("tên đăng nhập")
  );
}

export async function fetchPrescDetailHtml(page: Page, code: string): Promise<string> {
  const url = `${config.vietmis.baseUrl}/presc/${code}`;
  const response = await page.request.get(url, { timeout: 30000 });
  if (response.status() >= 400) {
    throw new Error(`GET ${url} failed with status ${response.status()}`);
  }

  const html = await response.text();
  if (isLikelyLoginHtml(html)) {
    throw new Error(`GET ${url} returned login page instead of prescription detail`);
  }

  return html;
}

export function parsePrescDetailHtml(html: string): PrescDetail {
  const $ = load(html);
  const result: PrescDetail = {
    header: {},
    medicineRows: [],
    medicineHeaders: [],
  };

  const tables = $("table").toArray();
  let infoTable: ReturnType<typeof $> | null = null;

  for (const table of tables) {
    const firstRowCells = $(table).find("tr").first().find("td, th");
    const colCount = firstRowCells.length;
    const secondCell = firstRowCells.eq(1).text().trim();

    if ((colCount === 3 || colCount === 6) && secondCell === ":") {
      infoTable = $(table);
      break;
    }
  }

  if (infoTable) {
    for (const row of infoTable.find("tr").toArray()) {
      const cells = $(row).find("td");
      const len = cells.length;

      if (len === 3) {
        const key = cells.eq(0).text().replace(/:/g, "").trim();
        const value = cells.eq(2).text().trim();
        if (key) result.header[key] = value;
      }

      if (len === 6) {
        const key1 = cells.eq(0).text().replace(/:/g, "").trim();
        const value1 = cells.eq(2).text().trim();
        const key2 = cells.eq(3).text().replace(/:/g, "").trim();
        const value2 = cells.eq(5).text().trim();
        if (key1) result.header[key1] = value1;
        if (key2) result.header[key2] = value2;
      }
    }
  }

  const footer = $(".ioc66_foot");
  const createdDate = footer.find(".r .d").first().text().trim().replace(/^Ngày\s+/i, "");
  const doctor = footer.find(".r .b").first().text().trim();
  if (createdDate) result.header["Ngày tạo"] = createdDate;
  if (doctor) result.header["Bác sĩ"] = doctor;

  // Revisit date: ".l" side has <div><strong>Ngày tái khám</strong>: 15/03/2026</div>
  // Extract the text after the colon (after stripping the <strong> label).
  const revisitDiv = footer.find(".l div").filter((_i, el) => {
    return $(el).text().toLowerCase().includes("tái khám");
  }).first();
  if (revisitDiv.length > 0) {
    const revisitText = revisitDiv.clone().find("strong").remove().end().text()
      .replace(/^:/, "").trim();
    if (revisitText) result.header["Ngày tái khám"] = revisitText;
  }

  result.medicineHeaders = ["STT", "Tên thuốc", "SL", "ĐVT", "Cách dùng"];

  let drugTable = $("table.print_drugtable").first();
  if (drugTable.length === 0) {
    for (const table of tables) {
      if (infoTable && table === infoTable.get(0)) continue;
      const rows = $(table).find("tr");
      if (rows.length > 0) {
        drugTable = $(table);
        break;
      }
    }
  }

  if (drugTable.length > 0) {
    for (const row of drugTable.find("tr").toArray()) {
      const cells = $(row).find("td");
      if (cells.length < 2) continue;

      const idx = cells.eq(0).text().replace(/\.$/, "").trim();
      const medCell = cells.eq(1);
      const strongs = medCell.find("strong");
      const medName = strongs.eq(0).text().trim();
      const qty = strongs.eq(1).text().trim();

      let unit = "";
      if (strongs.length > 1) {
        const qtyContainerText = strongs.eq(1).parent().text().trim();
        unit = qtyContainerText.replace(qty, "").trim();
      }

      const divs = medCell.find("div");
      const instructions = divs.length >= 3
        ? divs.last().text().trim()
        : medCell.text().replace(medName, "").replace(qty, "").replace(unit, "").trim();

      result.medicineRows.push([idx, medName, qty, unit, instructions]);
    }
  }

  return result;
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
  const html = await fetchPrescDetailHtml(page, code);
  return parsePrescDetailHtml(html);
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
  const doctorName     = get("bác sĩ", "bs", "doctor");

  // Revisit date: the footer .l side has "<strong>Ngày tái khám</strong>: <date>"
  // The text after the colon is the date value (may be empty).
  const revisitRaw = raw.header["Ngày tái khám"] ?? "";
  const revisitDateRaw = revisitRaw.trim();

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

  return { prescriptionCode: code, reasonForVisit, diagnosis, revisitDateRaw, doctorName, medicines };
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

