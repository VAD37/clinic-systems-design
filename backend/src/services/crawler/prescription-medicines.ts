/**
 * prescription-medicines.ts — Export medicine-level prescription data.
 *
 * Uses the "Xuất ra Excel" button on the prescriptions list page.
 * The site export is already medicine-level: one row per medicine,
 * with prescription info (ID, patient, doctor, dates, diagnosis) repeated.
 *
 * Output columns (match Don-thuoc-*.xls format):
 *   Mã đơn thuốc | Bệnh nhân | Ngày tái khám | Người lập | Ngày tạo
 *   | Chẩn đoán | Mã thuốc | Tên thuốc | SL | ĐVT | Cách dùng
 *
 * Modes:
 *   --mode=full      Try single export with all dates (default). Fast if server handles it.
 *   --mode=chunked   Export month-by-month and merge. Use if full times out.
 *   --from=YYYY-MM   Start month for chunked mode (default: 2020-01)
 *   --to=YYYY-MM     End month for chunked mode (default: current month)
 *
 * CLI:
 *   npm run crawler -- --action=export-presc-medicines
 *   npm run crawler -- --action=export-presc-medicines --mode=chunked
 *   npm run crawler -- --action=export-presc-medicines --mode=chunked --from=2023-01
 */

import fs from "fs/promises";
import path from "path";
import type { Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { writeXlsx, parseHtmlTable, decodeExportBuffer, isHtmlContent } from "./xlsx-writer";

const SVC = "presc-medicines";
const PAGE_PATH = "/_a1_1-117_14-presc_2-1.html";

// ── Date helpers ───────────────────────────────────────────────────────────────

/** Format date as d/m/yyyy (Vietnamese site format) */
function fmtDate(d: Date): string {
  return `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;
}

/** Generate list of [startDate, endDate] pairs, one per month from fromYM to toYM */
function monthChunks(fromYM: string, toYM: string): Array<[Date, Date]> {
  const [fy, fm] = fromYM.split("-").map(Number);
  const [ty, tm] = toYM.split("-").map(Number);
  const chunks: Array<[Date, Date]> = [];
  let y = fy, m = fm;
  while (y < ty || (y === ty && m <= tm)) {
    const start = new Date(y, m - 1, 1);
    const end = new Date(y, m, 0); // last day of month
    chunks.push([start, end]);
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return chunks;
}

// ── Page interaction ───────────────────────────────────────────────────────────

/** Navigate to presc page and set up the export state (all dates or date range). */
async function prepareExportPage(page: Page, dateRange?: { start: Date; end: Date }): Promise<void> {
  const url = config.vietmis.baseUrl + PAGE_PATH;
  await page.goto(url, { waitUntil: "networkidle" });

  if (!dateRange) {
    // All dates: check the cbk_all checkbox
    const cbkAll = page.locator('[name="cbk_all_ucDMDataManager2_Search1"]');
    if ((await cbkAll.count()) > 0) {
      const isChecked = await cbkAll.isChecked().catch(() => false);
      if (!isChecked) await cbkAll.check();
    }
  } else {
    // Specific date range: uncheck cbk_all, fill date inputs
    const cbkAll = page.locator('[name="cbk_all_ucDMDataManager2_Search1"]');
    if ((await cbkAll.count()) > 0) {
      const isChecked = await cbkAll.isChecked().catch(() => false);
      if (isChecked) await cbkAll.uncheck();
    }
    await page.evaluate(
      (args: { d1: string; d2: string }) => {
        const d = (globalThis as any).document;
        const s = d.getElementById("dp_ucDMDataManager2_Search1");
        const e = d.getElementById("dp_ucDMDataManager2_Search12");
        if (s) s.value = args.d1;
        if (e) e.value = args.d2;
      },
      { d1: fmtDate(dateRange.start), d2: fmtDate(dateRange.end) },
    );
  }

  // Submit search to apply the filter
  const searchBtn = page.locator('[name="ucDMDataManager2$Search1$btn_Search"]');
  if ((await searchBtn.count()) > 0) {
    await Promise.all([page.waitForLoadState("networkidle"), searchBtn.click()]);
  }
}

/** Click "Xuất ra Excel" and intercept the download. Returns parsed rows. */
async function clickExportAndParse(
  page: Page,
  label: string,
): Promise<{ headers: string[]; rows: string[][] } | null> {
  const exportBtn = page.locator('[name="ucDMDataManager2$Search1$btn_Export"]');
  if ((await exportBtn.count()) === 0) {
    logger.warn(SVC, `${label}: btn_Export not found`);
    return null;
  }

  logger.info(SVC, `${label}: clicking Xuất ra Excel...`);
  const t0 = Date.now();

  try {
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 120_000 }),
      exportBtn.click(),
    ]);

    const dlPath = await download.path();
    if (!dlPath) throw new Error("Download path null");

    const buf = await fs.readFile(dlPath);
    const dur = Date.now() - t0;

    if (buf.length < 100) {
      logger.warn(SVC, `${label}: empty download (${buf.length} bytes) after ${dur}ms`);
      return null;
    }

    if (!isHtmlContent(buf)) {
      // Real binary Excel — save as-is and return null (can't easily parse)
      logger.warn(SVC, `${label}: binary Excel received — saving raw file`);
      const rawPath = path.resolve("exports", `presc-medicines-raw-${Date.now()}.xls`);
      await fs.writeFile(rawPath, buf);
      return null;
    }

    const html = decodeExportBuffer(buf);
    const parsed = parseHtmlTable(html);
    logger.info(SVC, `${label}: ${parsed.rows.length} rows parsed in ${dur}ms`);
    return parsed;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn(SVC, `${label}: export failed — ${reason}`);
    return null;
  }
}

// ── Main ───────────────────────────────────────────────────────────────────────

export async function crawlerPrescriptionMedicines(): Promise<void> {
  const start = Date.now();

  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );

  const mode = (args.mode as string) || "full";
  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  let allHeaders: string[] = [];
  let allRows: string[][] = [];

  if (mode === "full") {
    logger.info(SVC, "Mode: full (all dates, single export)");
    await prepareExportPage(page);
    const result = await clickExportAndParse(page, "all-dates");

    if (result) {
      allHeaders = result.headers;
      allRows = result.rows;
    } else {
      logger.warn(SVC, "Full export failed. Try --mode=chunked");
      await closeBrowser();
      return;
    }
  } else {
    // Chunked: month by month
    const fromYM = (args.from as string) || "2020-01";
    const now = new Date();
    const toYM = (args.to as string) || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    const chunks = monthChunks(fromYM, toYM);

    logger.info(SVC, `Mode: chunked — ${chunks.length} months (${fromYM} → ${toYM})`);

    for (let i = 0; i < chunks.length; i++) {
      const [start, end] = chunks[i];
      const label = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")} (${i + 1}/${chunks.length})`;

      await prepareExportPage(page, { start, end });
      const result = await clickExportAndParse(page, label);

      if (result) {
        if (allHeaders.length === 0) allHeaders = result.headers;
        allRows.push(...result.rows);
        logger.info(SVC, `${label}: +${result.rows.length} rows (total: ${allRows.length})`);
      } else {
        logger.warn(SVC, `${label}: skipped (no data or timeout)`);
      }
    }
  }

  if (allRows.length === 0) {
    logger.warn(SVC, "No rows collected");
    await closeBrowser();
    return;
  }

  const durationMs = Date.now() - start;
  const filepath = await writeXlsx("presc-medicines", allHeaders, allRows, {
    sourceUrl: config.vietmis.baseUrl + PAGE_PATH,
    rowCount: allRows.length,
    durationMs,
    overwrite: true,
  });

  logger.info(SVC, `Done: ${allRows.length} medicine rows → ${path.basename(filepath)}`, { durationMs });
  await closeBrowser();
}
