/**
 * medicines.ts — Scrape the Thuốc - Vật tư (medicine catalog) list page.
 *
 * Page: Thuốc › Thuốc - Vật tư (/_a1_1-117_14-drugadm_2-1.html)
 *
 * Table columns (0-indexed after the leading action col):
 *   0: # (row number)
 *   1: Mã thuốc (medicine_id — numeric)
 *   2: Code
 *   3: Tên thuốc
 *   4: Đơn vị
 *   5: Giá bán
 *   6: Tồn kho
 *   7: Quy cách (packaging note)
 *   8: Danh mục
 *   9: Kích hoạt (checkbox icon)
 *   10+: In MV, Sửa, Xóa (action columns — ignored)
 *
 * NOTE: this page has NO date filter. Do NOT call clearDateRange().
 * The full catalog is always visible; just set max page size and paginate.
 *
 * Pure scraping — no DB imports.
 */

import type { Page } from "playwright";
import { config } from "../../shared/config";
import { setMaxPageSize, getPageCount, goToPage } from "./page-helpers";
import { logger } from "../../shared/logger";
import type { CrawlerMedicineListRow } from "../../shared/schema";

const SVC = "medicine-list";
const MED_LIST_PATH = "/_a1_1-117_14-drugadm_2-1.html";

// ── Navigation ─────────────────────────────────────────────────────────────────

/**
 * Navigate to the medicines list page and set max page size.
 * Does NOT call clearDateRange — this page has no date filter.
 */
export async function navigateToMedicineListPage(page: Page): Promise<void> {
  const url = config.vietmis.baseUrl + MED_LIST_PATH;
  logger.info(SVC, `Loading medicine list: ${url}`);
  await page.goto(url, { waitUntil: "networkidle" });
  await setMaxPageSize(page, SVC);
}

// ── Row extractor ──────────────────────────────────────────────────────────────

/**
 * Extract all medicine rows from the current list page.
 *
 * Runs inside the browser via page.evaluate().
 * Rows without a parseable numeric medicine_id are silently skipped.
 */
export async function extractMedicineListRows(page: Page): Promise<CrawlerMedicineListRow[]> {
  const raw = await page.evaluate(new Function(String.raw`
    var rows = [];
    var trs = document.querySelectorAll("table tbody tr");
    for (var i = 0; i < trs.length; i++) {
      var tr = trs[i];
      var tds = tr.querySelectorAll("td");
      // Minimum columns: #, Mã thuốc, Code, Tên, Đơn vị, Giá bán, Tồn kho, Quy cách, Danh mục, Kích hoạt
      if (tds.length < 10) continue;

      // Column layout (0-indexed):
      //   0: # (row number)
      //   1: Mã thuốc
      //   2: Code
      //   3: Tên thuốc
      //   4: Đơn vị
      //   5: Giá bán
      //   6: Tồn kho
      //   7: Quy cách
      //   8: Danh mục
      //   9: Kích hoạt (active checkbox cell — contains icon element when active)

      var medIdRaw = (tds[1].textContent || "").trim();
      var medId    = parseInt(medIdRaw, 10);
      if (!medId || medId <= 0) continue;  // skip header or malformed rows

      // Kích hoạt: active when the cell contains a checked/active icon child
      var activeCell = tds[9];
      var isActive = activeCell.querySelector(".pe-7s-check, .active, [class*='check']") !== null
                  || (activeCell.textContent || "").trim().length > 0;

      rows.push({
        medicineId:    medId,
        code:          (tds[2].textContent || "").trim(),
        medName:       (tds[3].textContent || "").trim(),
        unit:          (tds[4].textContent || "").trim(),
        sellPrice:     (tds[5].textContent || "").trim(),
        stock:         (tds[6].textContent || "").trim(),
        packagingNote: (tds[7].textContent || "").trim(),
        category:      (tds[8].textContent || "").trim(),
        isActive:      isActive
      });
    }
    return rows;
  `) as () => CrawlerMedicineListRow[]);

  const skipped = (raw as unknown as Array<{ medicineId: number }>)
    .filter((r) => !r.medicineId)
    .length;
  if (skipped > 0) {
    logger.warn(SVC, `Skipped ${skipped} row(s) with no valid medicine ID`);
  }

  return raw;
}

// ── Multi-page collect ─────────────────────────────────────────────────────────

/**
 * Collect all medicine list rows across all pages.
 * Deduplicates by medicine_id to handle any overlap between pages.
 */
export async function collectAllMedicineListRows(
  page: Page,
): Promise<CrawlerMedicineListRow[]> {
  await navigateToMedicineListPage(page);

  const totalPages = await getPageCount(page);
  logger.info(SVC, `Medicine list: ${totalPages} page(s)`);

  const seen = new Map<number, CrawlerMedicineListRow>();

  for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
    if (pageNum > 1) {
      await goToPage(page, pageNum);
    }

    const rows = await extractMedicineListRows(page);
    let newCount = 0;

    for (const row of rows) {
      if (seen.has(row.medicineId)) continue;
      seen.set(row.medicineId, row);
      newCount++;
    }

    logger.info(SVC, `Medicine page ${pageNum}/${totalPages}: ${rows.length} row(s), ${newCount} new (total: ${seen.size})`);
  }

  const result = Array.from(seen.values());
  logger.info(SVC, `Total medicine list rows collected: ${result.length}`);
  return result;
}
