/**
 * invoice-detail.ts — Scrape invoice detail pages from /bills/{code}.
 *
 * For each invoice code, navigates to the detail page and extracts
 * line items (Thuốc/VTYT, Đơn giá, SL, Số tiền, Dịch vụ).
 *
 * Input: codes from CLI, or auto-loaded from the latest bills export.
 * Output: backend/exports/invoice-items-{timestamp}.xlsx
 *
 * CLI:
 *   npm run crawler -- --action=scrape-invoice-details --codes=HD260323001,HD260323002
 *   npm run crawler -- --action=scrape-invoice-details --source=exports/bills-20260323-1050.xlsx
 *   npm run crawler -- --action=scrape-invoice-details  (auto-find latest bills export)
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

const SVC = "invoice-detail";

/** Scan an xlsx file for cells starting with "HD" — invoice codes */
async function loadCodesFromExcel(filePath: string): Promise<string[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const ws = wb.getWorksheet("Data") || wb.worksheets[0];
  if (!ws) return [];

  const codes: string[] = [];
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return; // skip header
    row.eachCell((cell) => {
      const val = String(cell.value || "").trim();
      if (val.startsWith("HD") && !codes.includes(val)) {
        codes.push(val);
      }
    });
  });
  return codes;
}

/** Find the most recent file in exports/ matching a prefix */
async function findLatestExport(prefix: string): Promise<string | null> {
  const dir = path.resolve("exports");
  try {
    const files = await fs.readdir(dir);
    const matching = files
      .filter((f) => f.startsWith(prefix) && (f.endsWith(".xlsx") || f.endsWith(".xls")))
      .sort()
      .reverse();
    return matching[0] ? path.join(dir, matching[0]) : null;
  } catch {
    return null;
  }
}

/** Scrape the detail page for a single invoice, returning all table items */
async function scrapeInvoiceDetail(
  page: Page,
  code: string,
): Promise<{ headers: string[]; rows: string[][] }> {
  const url = `${config.vietmis.baseUrl}/bills/${code}`;
  await page.goto(url, { waitUntil: "networkidle" });

  return page.evaluate(new Function("invoiceCode", `
    var headers = [], rows = [];
    var tables = document.querySelectorAll("table");
    for (var t = 0; t < tables.length; t++) {
      var trs = tables[t].querySelectorAll("tr");
      if (trs.length < 2) continue;
      var ths = trs[0].querySelectorAll("th, td");
      var h = [];
      for (var i = 0; i < ths.length; i++) h.push((ths[i].textContent || "").trim());
      if (h.length < 2) continue;
      if (headers.length === 0) headers = ["Mã HĐ"].concat(h);
      for (var j = 1; j < trs.length; j++) {
        var tds = trs[j].querySelectorAll("td");
        if (tds.length < 2) continue;
        var row = [invoiceCode];
        for (var k = 0; k < tds.length; k++) row.push((tds[k].textContent || "").trim());
        rows.push(row);
      }
    }
    return { headers: headers, rows: rows };
  `) as (code: string) => { headers: string[]; rows: string[][] }, code);
}

export async function crawlerInvoiceDetail(): Promise<void> {
  const start = Date.now();

  // Parse CLI args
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
    const latest = await findLatestExport("bills-");
    if (latest) {
      logger.info(SVC, `Auto-loading codes from ${path.basename(latest)}`);
      codes = await loadCodesFromExcel(latest);
    }
  }

  if (codes.length === 0) {
    logger.warn(SVC, "No invoice codes found. Use --codes=HD... or --source=path/to/bills.xlsx");
    return;
  }

  logger.info(SVC, `Scraping ${codes.length} invoice detail pages...`);

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  let allHeaders: string[] = [];
  const allRows: string[][] = [];

  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    const itemStart = Date.now();

    try {
      const { headers, rows } = await scrapeInvoiceDetail(page, code);
      if (allHeaders.length === 0 && headers.length > 0) allHeaders = headers;
      allRows.push(...rows);

      const dur = Date.now() - itemStart;
      logger.info(SVC, `${i + 1}/${codes.length} ${code}: ${rows.length} items (${dur}ms)`);
    } catch (err) {
      logger.error(SVC, `Failed: ${code}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (allRows.length === 0) {
    logger.warn(SVC, "No items found across all invoices");
    await closeBrowser();
    return;
  }

  const durationMs = Date.now() - start;
  const filepath = await writeXlsx("invoice-items", allHeaders, allRows, {
    sourceUrl: `${config.vietmis.baseUrl}/bills/{code}`,
    rowCount: allRows.length,
    durationMs,
  });

  logger.info(SVC, `Done: ${allRows.length} items from ${codes.length} invoices → ${path.basename(filepath)}`, { durationMs });
  await closeBrowser();
}
