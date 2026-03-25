/**
 * page-helpers.ts — Shared ASP.NET WebForms page interaction utilities.
 *
 * All list pages on vietmis.vn use the same ucDMDataManager2 control with
 * standardised field names for pagination, page size, and date filters.
 */

import type { Page } from "playwright";
import { logger } from "../../shared/logger";

// ── Pagination ─────────────────────────────────────────────────────────────────

/** Set the page-size dropdown to maximum available. Returns selected size. */
export async function setMaxPageSize(page: Page, svc = "page-helpers"): Promise<number> {
  const sel = page.locator('[name="ucDMDataManager2$Paging21$ddl_PageSize"]');
  if ((await sel.count()) === 0) return 20;

  // Skip if not visible (e.g. hidden when "Tất Cả" / all-records mode is active)
  const isVisible = await sel.isVisible().catch(() => false);
  if (!isVisible) return 0;

  const options = await sel.locator("option").allTextContents();
  const maxVal = options.reduce((max, o) => {
    const n = parseInt(o);
    return n > max ? n : max;
  }, 0);

  if (maxVal > 20) {
    await sel.selectOption(String(maxVal));
    await page.waitForLoadState("networkidle");
    logger.info(svc, `Page size → ${maxVal}`);
  }
  return maxVal || 20;
}

/** Return the highest page number visible in pagination buttons. */
export async function getPageCount(page: Page): Promise<number> {
  return page.evaluate(new Function(`
    var buttons = document.querySelectorAll(".pager input[type=button], .pager a, [onclick*='goto_page']");
    var max = 1;
    for (var i = 0; i < buttons.length; i++) {
      var val = parseInt(buttons[i].value || buttons[i].textContent || "0");
      if (val > max) max = val;
    }
    return max;
  `) as () => number);
}

/** Navigate to page N via the page-index text box + Go button (or JS fallback). */
export async function goToPage(page: Page, pageNum: number): Promise<void> {
  const goBtn = page.locator('[name="ucDMDataManager2$Paging21$btn_Go"]');
  const isBtnVisible = await goBtn.isVisible().catch(() => false);

  if (isBtnVisible) {
    await page.locator('[name="ucDMDataManager2$Paging21$txt_PageIndex"]').fill(String(pageNum));
    await Promise.all([page.waitForLoadState("networkidle"), goBtn.click()]);
  } else {
    // Pagination controls hidden (e.g. in "Tất Cả" mode) — use __doPostBack directly
    await Promise.all([
      page.waitForLoadState("networkidle"),
      page.evaluate((n: number) => {
        const g = (globalThis as any);
        const txt = g.document.querySelector('[name="ucDMDataManager2$Paging21$txt_PageIndex"]');
        if (txt) txt.value = String(n);
        if (typeof g.goto_page === "function") {
          g.goto_page(n);
        } else if (typeof g.__doPostBack === "function") {
          g.__doPostBack("ucDMDataManager2$Paging21$btn_Go", "");
        }
      }, pageNum),
    ]);
  }
}

// ── Table extraction ───────────────────────────────────────────────────────────

/** Extract column headers from the main (largest) table on the page. */
export async function extractTableHeaders(page: Page): Promise<string[]> {
  return page.evaluate(new Function(`
    var mainTable = null, maxRows = 0;
    var tables = document.querySelectorAll("table");
    for (var i = 0; i < tables.length; i++) {
      var count = tables[i].querySelectorAll("tbody tr, tr").length;
      if (count > maxRows) { maxRows = count; mainTable = tables[i]; }
    }
    if (!mainTable) return [];
    var ths = mainTable.querySelectorAll("thead th");
    if (ths.length > 0) {
      return Array.from(ths).map(function(th) { return (th.textContent || "").trim(); });
    }
    var firstRow = mainTable.querySelector("tr");
    if (!firstRow) return [];
    return Array.from(firstRow.querySelectorAll("th, td")).map(function(c) {
      return (c.textContent || "").trim();
    });
  `) as () => string[]);
}

/** Extract all data rows from the main (largest) table on the page. */
export async function extractTableRows(page: Page): Promise<string[][]> {
  return page.evaluate(new Function(`
    var mainTable = null, maxRows = 0;
    var tables = document.querySelectorAll("table");
    for (var i = 0; i < tables.length; i++) {
      var count = tables[i].querySelectorAll("tbody tr, tr").length;
      if (count > maxRows) { maxRows = count; mainTable = tables[i]; }
    }
    if (!mainTable) return [];
    var rows = [];
    var trs = mainTable.querySelectorAll("tbody tr");
    for (var j = 0; j < trs.length; j++) {
      var tds = trs[j].querySelectorAll("td");
      if (tds.length < 2) continue;
      var row = [];
      for (var k = 0; k < tds.length; k++) row.push((tds[k].textContent || "").trim());
      rows.push(row);
    }
    return rows;
  `) as () => string[][]);
}

// ── Date filter ────────────────────────────────────────────────────────────────

/**
 * Clear all date filters to show ALL records ("Tất Cả").
 *
 * Strategy (in order of preference):
 *   1. Check the cbk_all checkbox (means "all time") — most reliable
 *   2. If no checkbox: clear both datepicker inputs (empty = no filter on some pages)
 *   3. Re-submit the search form
 */
export async function clearDateRange(page: Page): Promise<void> {
  // Prefer: check the "Tất Cả" checkbox (cbk_all_ucDMDataManager2_Search1)
  const cbkAll = page.locator('[name="cbk_all_ucDMDataManager2_Search1"]');
  const hasCbk = (await cbkAll.count()) > 0;

  if (hasCbk) {
    const isChecked = await cbkAll.isChecked().catch(() => false);
    if (!isChecked) {
      await cbkAll.check();
    }
  } else {
    // Fallback: clear date text inputs
    const hasDateInputs = (await page.locator("#dp_ucDMDataManager2_Search1").count()) > 0;
    if (hasDateInputs) {
      await page.evaluate(() => {
        const d = (globalThis as any).document;
        const s = d.getElementById("dp_ucDMDataManager2_Search1");
        const e = d.getElementById("dp_ucDMDataManager2_Search12");
        if (s) s.value = "";
        if (e) e.value = "";
      });
    }
  }

  // Resubmit search if button exists
  const searchBtn = page.locator('[name="ucDMDataManager2$Search1$btn_Search"]');
  if ((await searchBtn.count()) > 0) {
    await Promise.all([page.waitForLoadState("networkidle"), searchBtn.click()]);
  }
}

// ── Generic full-page scraper ──────────────────────────────────────────────────

/**
 * Navigate to a list page, clear date filters, set max page size, then scrape
 * every page. Returns { headers, rows }.
 *
 * This is the primary approach for all list pages — more reliable than Excel
 * export because it includes all extra columns visible in the HTML.
 */
export async function scrapeAllPages(
  page: Page,
  url: string,
  svc: string,
): Promise<{ headers: string[]; rows: string[][] }> {
  await page.goto(url, { waitUntil: "networkidle" });
  await clearDateRange(page);
  await setMaxPageSize(page, svc);

  const totalPages = await getPageCount(page);
  const headers = await extractTableHeaders(page);

  logger.info(svc, `${totalPages} page(s) to scrape | headers: ${headers.join(" | ")}`);

  const allRows: string[][] = [];
  for (let p = 1; p <= totalPages; p++) {
    const t0 = Date.now();
    if (p > 1) await goToPage(page, p);
    const rows = await extractTableRows(page);
    allRows.push(...rows);
    logger.info(svc, `Page ${p}/${totalPages}: ${rows.length} rows (${Date.now() - t0}ms)`);
  }

  return { headers, rows: allRows };
}
