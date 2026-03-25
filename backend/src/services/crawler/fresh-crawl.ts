/**
 * fresh-crawl.ts — Daily fresh data crawl for new patient examinations.
 *
 * Best approach for daily sync:
 *   1. Scrape Báo cáo › Danh sách BN khám (plist01) → get today's prescription IDs + basic info
 *   2. For each prescription ID → GET /presc/{code} → full data (name, phone, medicines)
 *   3. Output combined: one row per medicine, with patient phone always included
 *
 * Output: backend/exports/fresh-{YYYYMMDD}-{HHmm}.xlsx
 *
 * CLI:
 *   npm run crawler -- --action=fresh-crawl           (today only)
 *   npm run crawler -- --action=fresh-crawl --days=7  (last 7 days)
 */

import type { Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { writeXlsx } from "./xlsx-writer";
import {
  scrapeAllPages,
  setMaxPageSize,
  getPageCount,
  goToPage,
  extractTableRows,
  extractTableHeaders,
  clearDateRange,
} from "./page-helpers";

const SVC = "fresh-crawl";
const EXAMLIST_PATH = "/_a1_1-117_14-plist01_2-1.html";

const OUTPUT_HEADERS = [
  "Ngày",
  "Mã đơn thuốc",
  "Bệnh nhân",
  "Mã BN",
  "Chẩn đoán",
  "Ngày tái khám",
  "Phone",
  "Ghi chú phone",
  "Mã thuốc",
  "Tên thuốc",
  "SL",
  "ĐVT",
  "Cách dùng",
];

// ── Plist01 scraper (date-filtered) ───────────────────────────────────────────

/** Scrape plist01 for the last N days. Returns rows with column index map. */
async function scrapeExamListRecent(
  page: Page,
  days: number,
): Promise<{ headers: string[]; rows: string[][] }> {
  const url = config.vietmis.baseUrl + EXAMLIST_PATH;
  await page.goto(url, { waitUntil: "networkidle" });

  if (days <= 0) {
    // No date filter — all records
    await clearDateRange(page);
  } else {
    // Set date range: last N days
    const end = new Date();
    const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
    const fmt = (d: Date) => `${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`;

    await page.evaluate(
      (args: { d1: string; d2: string }) => {
        const d = (globalThis as any).document;
        const s = d.getElementById("dp_ucDMDataManager2_Search1");
        const e = d.getElementById("dp_ucDMDataManager2_Search12");
        if (s) s.value = args.d1;
        if (e) e.value = args.d2;
      },
      { d1: fmt(start), d2: fmt(end) },
    );

    const searchBtn = page.locator('[name="ucDMDataManager2$Search1$btn_Search"]');
    if ((await searchBtn.count()) > 0) {
      await Promise.all([page.waitForLoadState("networkidle"), searchBtn.click()]);
    }
  }

  await setMaxPageSize(page, SVC);
  const totalPages = await getPageCount(page);
  const headers = await extractTableHeaders(page);

  logger.info(SVC, `plist01: ${totalPages} page(s) | columns: ${headers.join(" | ")}`);

  const allRows: string[][] = [];
  for (let p = 1; p <= totalPages; p++) {
    if (p > 1) await goToPage(page, p);
    const rows = await extractTableRows(page);
    allRows.push(...rows);
    logger.info(SVC, `plist01 page ${p}/${totalPages}: ${rows.length} rows`);
  }

  return { headers, rows: allRows };
}

// ── Prescription detail scraper ────────────────────────────────────────────────

/** Extract prescription ID from an exam list row. Looks for DT-prefixed cell. */
function findPrescId(row: string[]): string {
  return row.find((c) => c.startsWith("DT")) || "";
}

interface PrescInfo {
  phone: string;
  phoneNote: string;
  medicines: Array<{ id: string; name: string; qty: string; unit: string; usage: string }>;
}

async function fetchPrescDetail(page: Page, code: string): Promise<PrescInfo> {
  const url = `${config.vietmis.baseUrl}/presc/${code}`;
  await page.goto(url, { waitUntil: "networkidle" });

  return page.evaluate(new Function("prescCode", `
    var result = { phone: "", phoneNote: "", medicines: [] };

    // Find phone number in page text
    var bodyText = document.body ? (document.body.innerText || "") : "";
    var phoneMatch = bodyText.match(/(?:SĐT|ĐT|Điện thoại|Phone)[:\\s]+([0-9][0-9\\s\\-\\.]{7,14})/i)
                  || bodyText.match(/\\b(0[3-9][0-9]{8})\\b/);
    if (phoneMatch) result.phone = phoneMatch[1].replace(/\\s+/g, "").trim();

    // Look for a phone note (text right after the phone number on the same line)
    if (result.phone) {
      var noteMatch = bodyText.match(new RegExp(result.phone.replace(/[.*+?^$\{}()|[\\]\\\\]/g, '\\\\$&') + '[^\\n]*?([A-Za-zÀ-ỹ][^\\n]{5,60})'));
      if (noteMatch) result.phoneNote = noteMatch[1].trim();
    }

    // Find the medicine table (largest table on page)
    var tables = document.querySelectorAll("table");
    var bigTable = null, maxRows = 0;
    for (var t = 0; t < tables.length; t++) {
      var rowCount = tables[t].querySelectorAll("tr").length;
      if (rowCount > maxRows) { maxRows = rowCount; bigTable = tables[t]; }
    }

    if (bigTable) {
      var trs = bigTable.querySelectorAll("tr");
      // Skip header row
      for (var i = 1; i < trs.length; i++) {
        var tds = trs[i].querySelectorAll("td");
        if (tds.length < 3) continue;
        var cells = [];
        for (var k = 0; k < tds.length; k++) cells.push((tds[k].textContent || "").trim());
        result.medicines.push({
          id:    cells[0] || "",
          name:  cells[1] || "",
          qty:   cells[2] || "",
          unit:  cells[3] || "",
          usage: cells[4] || "",
        });
      }
    }

    return result;
  `) as (code: string) => PrescInfo, code);
}

// ── Combine exam list + presc detail ──────────────────────────────────────────

function colIdx(headers: string[], ...candidates: string[]): number {
  for (const c of candidates) {
    const i = headers.findIndex((h) => h.toLowerCase().includes(c.toLowerCase()));
    if (i >= 0) return i;
  }
  return -1;
}

// ── Main ───────────────────────────────────────────────────────────────────────

export async function crawlerFreshCrawl(): Promise<void> {
  const start = Date.now();

  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );

  const days = parseInt((args.days as string) || "1", 10);
  logger.info(SVC, `Starting fresh crawl (last ${days} day(s))`);

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  // Step 1: get exam list
  const { headers, rows: examRows } = await scrapeExamListRecent(page, days);

  if (examRows.length === 0) {
    logger.info(SVC, "No exam records found for the period");
    await closeBrowser();
    return;
  }

  logger.info(SVC, `Found ${examRows.length} exam records`);

  // Detect column indices from headers
  const idxDate     = colIdx(headers, "ngày", "date");
  const idxPrescId  = colIdx(headers, "mã đ", "đơn thuốc", "presc");
  const idxName     = colIdx(headers, "bệnh nhân", "họ tên", "name");
  const idxPatId    = colIdx(headers, "mã bn", "mã bệnh nhân", "patient id");
  const idxDiag     = colIdx(headers, "chẩn đoán", "diagnosis");
  const idxRevisit  = colIdx(headers, "tái khám", "revisit");

  // Step 2: fetch detail for each prescription
  const allRows: string[][] = [];
  const seenCodes = new Set<string>();

  for (let i = 0; i < examRows.length; i++) {
    const examRow = examRows[i];
    const prescId = idxPrescId >= 0 ? examRow[idxPrescId] : findPrescId(examRow);

    if (!prescId || seenCodes.has(prescId)) continue;
    seenCodes.add(prescId);

    const t0 = Date.now();
    try {
      const detail = await fetchPrescDetail(page, prescId);
      const baseFields = [
        idxDate    >= 0 ? examRow[idxDate]    : "",
        prescId,
        idxName    >= 0 ? examRow[idxName]    : "",
        idxPatId   >= 0 ? examRow[idxPatId]   : "",
        idxDiag    >= 0 ? examRow[idxDiag]    : "",
        idxRevisit >= 0 ? examRow[idxRevisit] : "",
        detail.phone,
        detail.phoneNote,
      ];

      if (detail.medicines.length === 0) {
        allRows.push([...baseFields, "", "", "", "", ""]);
      } else {
        for (const m of detail.medicines) {
          allRows.push([...baseFields, m.id, m.name, m.qty, m.unit, m.usage]);
        }
      }

      logger.info(SVC, `${i + 1}/${examRows.length} ${prescId}: ${detail.medicines.length} medicine(s), phone=${detail.phone || "—"} (${Date.now() - t0}ms)`);
    } catch (err) {
      logger.error(SVC, `Failed: ${prescId}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (allRows.length === 0) {
    logger.warn(SVC, "No output rows produced");
    await closeBrowser();
    return;
  }

  const durationMs = Date.now() - start;
  const filepath = await writeXlsx("fresh", OUTPUT_HEADERS, allRows, {
    sourceUrl: config.vietmis.baseUrl + EXAMLIST_PATH,
    rowCount: allRows.length,
    durationMs,
    overwrite: true,
  });

  logger.info(SVC, `Done: ${allRows.length} rows from ${seenCodes.size} prescriptions → ${filepath}`, { durationMs });
  await closeBrowser();
}
