/**
 * page-helpers.ts — Shared ASP.NET WebForms page interaction utilities.
 *
 * All list pages on vietmis.vn use the same ucDMDataManager2 control with
 * standardised field names for pagination, page size, and date filters.
 */

import type { Page } from "playwright";
import { logger } from "../../shared/logger";

// ── Shared wait helper ─────────────────────────────────────────────────────────

/**
 * Wait for the list table to have at least one row after an ASP.NET postback.
 *
 * ASP.NET UpdatePanel finishes its XHR (network goes idle) before the DOM
 * re-renders.  This helper bridges that gap so callers don't need their own
 * table-repopulation waits.
 */
async function waitForTableReady(page: Page): Promise<void> {
  await page
    .waitForFunction(
      `(function(){
        var t = document.querySelector("#dm_list_tbl tbody") || document.querySelector("table tbody");
        return t && t.querySelectorAll("tr").length > 0;
      })()`,
      { timeout: 10000 },
    )
    .catch(() => undefined);
}

/**
 * Wait for an ASP.NET UpdatePanel postback to complete.
 *
 * ASP.NET wraps `__doPostBack` in `setTimeout(..., 0)`, so the XHR starts
 * *after* the JS that triggered it finishes.  `page.waitForLoadState("networkidle")`
 * will resolve immediately (no in-flight requests yet).
 *
 * Fix: register a response listener *before* the action, then await it after.
 * We wait for full body download (`response.finished()`) because the DOM update
 * happens in the XHR onreadystatechange callback after the response body arrives.
 * Falls back gracefully (10 s timeout) if no POST fires (e.g. no-op change).
 */
async function waitForPostback(page: Page): Promise<void> {
  const resp = await page
    .waitForResponse(
      (r) => r.request().method() === "POST",
      { timeout: 10_000 },
    )
    .catch(() => null);
  if (resp) await resp.finished().catch(() => undefined);
  await waitForTableReady(page);
}

// ── Pagination ─────────────────────────────────────────────────────────────────

/** Set the page-size dropdown to maximum available. Returns selected size. */
export async function setMaxPageSize(page: Page, svc = "page-helpers"): Promise<number> {
  const sel = page.locator('[name="ucDMDataManager2$Paging21$ddl_PageSize"]');
  const count = await sel.count();
  if (count === 0) {
    logger.info(svc, `Page size dropdown not found (selector not present). Using default 20.`);
    return 20;
  }

  const options = await sel.locator("option").evaluateAll((opts) =>
    opts.map((o) => (o as any).value || ((o as any).textContent || "").trim()),
  );
  const maxVal = options.reduce((max, o) => {
    const n = Number.parseInt(String(o).replace(/[^0-9]/g, ""), 10);
    return n > max ? n : max;
  }, 0);

  logger.info(svc, `Page size dropdown options: ${options.join(", ")} (max: ${maxVal})`);

  let selectedSize = 20;
  if (maxVal > 20) {
    try {
      // Register a response listener BEFORE the action so we reliably catch the
      // POST that ASP.NET fires via setTimeout(__doPostBack, 0).
      const postback = waitForPostback(page);
      // Set the value and call __doPostBack directly — selectOption may not
      // trigger ASP.NET's inline onchange handler.
      await page.evaluate((val: number) => {
        const s = document.querySelector(
          '[name="ucDMDataManager2$Paging21$ddl_PageSize"]',
        ) as HTMLSelectElement | null;
        if (!s) return;
        s.value = String(val);
        const w = globalThis as any;
        if (typeof w.__doPostBack === "function") {
          w.__doPostBack("ucDMDataManager2$Paging21$ddl_PageSize", "");
        } else {
          s.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }, maxVal);
      await postback;
    } catch (err) {
      logger.warn(svc, `Page size selection failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    selectedSize = maxVal;
  } else {
    logger.info(svc, `Page size ${maxVal} is ≤ 20, keeping current value`);
    selectedSize = maxVal || 20;
  }

  const selectedUi = Number.parseInt(await sel.inputValue().catch(() => String(selectedSize)), 10);
  const rowCount = await page.locator("table tbody tr").count().catch(() => 0);
  const finalSize = Number.isFinite(selectedUi) && selectedUi > 0 ? selectedUi : selectedSize || 20;
  logger.info(svc, `Page size settled → ${finalSize}; visible rows now: ${rowCount}`);
  return finalSize;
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

export interface PagingState {
  activePage: number;
  pageInput: number;
  rowCount: number;
  signature: string;
}

/** Read a compact paging state so callers can verify page/data transitions. */
export async function readPagingState(page: Page): Promise<PagingState> {
  return page.evaluate(new Function(`
    var tbody = document.querySelector("#dm_list_tbl tbody") || document.querySelector("table tbody");
    var rows = tbody ? tbody.querySelectorAll("tr") : [];
    var rowCount = rows.length;
    var codes = [];
    for (var i = 0; i < rows.length && i < 3; i++) {
      var cell = rows[i].querySelector("td:nth-child(3)") || rows[i].querySelector("td:nth-child(2)");
      codes.push(cell ? (cell.textContent || "").trim() : "");
    }

    var activeEl = document.querySelector(".dm_paging_active input[type=button]")
      || document.querySelector(".dm_paging_active");
    var activePage = parseInt((activeEl && (activeEl.value || activeEl.textContent)) || "0", 10) || 0;

    var inputEl = document.querySelector('[name="ucDMDataManager2$Paging21$txt_PageIndex"]');
    var pageInput = parseInt((inputEl && inputEl.value) || "0", 10) || 0;

    if (activePage <= 0) activePage = pageInput > 0 ? pageInput : 1;

    return {
      activePage: activePage,
      pageInput: pageInput,
      rowCount: rowCount,
      signature: codes.join("|")
    };
  `) as () => PagingState);
}

/** Navigate to page N via  the page-index text box + Go button (or JS fallback). */
export async function goToPage(page: Page, pageNum: number): Promise<void> {
  const before = await readPagingState(page);
  const startedAt = Date.now();
  
  // Try clicking the direct page button first (pages 1-8 and last few)
  const pageBtn = page.locator(`input[onclick*="goto_page"][value="${pageNum}"]`);
  const btnCount = await pageBtn.count();

  if (btnCount > 0) {
    await pageBtn.first().click();
  } else {
    // Use txt_PageIndex + btn_Go submit for pages not directly visible in paginator
    const txtPageIndex = page.locator('[name="ucDMDataManager2$Paging21$txt_PageIndex"]');
    await txtPageIndex.fill(String(pageNum));

    const goBtn = page.locator('[name="ucDMDataManager2$Paging21$btn_Go"]');
    const isBtnVisible = await goBtn.isVisible().catch(() => false);

    if (isBtnVisible) {
      await goBtn.click();
    } else {
      // Fallback: trigger goto_page or __doPostBack via JS
      await page.evaluate((n: number) => {
        const g = (globalThis as any);
        const doc = g.document;
        // Try goto_page on a button with matching value
        const btns = doc.querySelectorAll('input[onclick*="goto_page"]');
        for (let i = 0; i < btns.length; i++) {
          if (parseInt(btns[i].value, 10) === n) {
            btns[i].click();
            return;
          }
        }
        // Set text input and use doPostBack
        const txt = doc.querySelector('[name="ucDMDataManager2$Paging21$txt_PageIndex"]');
        if (txt) txt.value = String(n);
        if (typeof g.__doPostBack === "function") {
          g.__doPostBack("ucDMDataManager2$Paging21$btn_Go", "");
        }
      }, pageNum);
    }
  }

  // Wait until both page marker and table signature indicate the new page is active.
  const beforeSigEscaped = JSON.stringify(before.signature || "");
  await page.waitForFunction(
    `(function() {
      var activeEl = document.querySelector(".dm_paging_active input[type=button]") || document.querySelector(".dm_paging_active");
      var activePage = parseInt((activeEl && (activeEl.value || activeEl.textContent)) || "0", 10) || 0;
      var inputEl = document.querySelector('[name="ucDMDataManager2$Paging21$txt_PageIndex"]');
      var pageInput = parseInt((inputEl && inputEl.value) || "0", 10) || 0;

      var tbody = document.querySelector("#dm_list_tbl tbody") || document.querySelector("table tbody");
      var rows = tbody ? tbody.querySelectorAll("tr") : [];
      var rowCount = rows.length;
      var codes = [];
      for (var i = 0; i < rows.length && i < 3; i++) {
        var cell = rows[i].querySelector("td:nth-child(3)") || rows[i].querySelector("td:nth-child(2)");
        codes.push(cell ? (cell.textContent || "").trim() : "");
      }
      var signature = codes.join("|");

      var pageOk = (activePage === ${pageNum}) || (pageInput === ${pageNum});
      var dataChanged = (signature !== ${beforeSigEscaped}) || (rowCount !== ${before.rowCount});
      return pageOk && dataChanged;
    })()`,
    { timeout: 12000 },
  ).catch(() => {
    // Fallback when DOM transition signal is weak.
    return page.waitForLoadState("networkidle");
  });

  const after = await readPagingState(page);
  const pageOk = after.activePage === pageNum || after.pageInput === pageNum;
  const dataChanged = after.signature !== before.signature || after.rowCount !== before.rowCount;

  if (!pageOk) {
    logger.warn("page-helpers", `goToPage(${pageNum}) page marker mismatch: active=${after.activePage}, input=${after.pageInput}`);
  }
  if (!dataChanged) {
    logger.warn("page-helpers", `goToPage(${pageNum}) table signature unchanged: ${after.signature || "(empty)"}`);
  }

  logger.info(
    "page-helpers",
    `goToPage(${pageNum}) done in ${Date.now() - startedAt}ms | before(page=${before.activePage}, rows=${before.rowCount}, sig=${before.signature || "-"}) -> after(page=${after.activePage}, rows=${after.rowCount}, sig=${after.signature || "-"})`,
  );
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
  let shouldSubmitSearch = false;

  // Prefer: check the "Tất Cả" checkbox (cbk_all_ucDMDataManager2_Search1)
  const cbkAll = page.locator('[name="cbk_all_ucDMDataManager2_Search1"]');
  const hasCbk = (await cbkAll.count()) > 0;

  if (hasCbk) {
    const isChecked = await cbkAll.isChecked().catch(() => false);
    if (!isChecked) {
      await cbkAll.check();
      // Checkbox may trigger an ASP.NET AutoPostBack — let it finish before
      // we click the search button, otherwise two overlapping postbacks race.
      await page.waitForLoadState("networkidle");
      shouldSubmitSearch = true;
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
      shouldSubmitSearch = true;
    }
  }

  // Resubmit search only when a date-related control was actually adjusted.
  const searchBtn = page.locator('[name="ucDMDataManager2$Search1$btn_Search"]');
  if (shouldSubmitSearch && (await searchBtn.count()) > 0) {
    await searchBtn.click();
    await page.waitForLoadState("networkidle");
    await waitForTableReady(page);
  }

  // Always ensure table is ready before returning — page.goto may have
  // loaded the initial view before the data table was fully populated.
  await waitForTableReady(page);
}

/**
 * Apply a date range filter ("Từ ngày" / "Đến ngày") and refresh the table.
 *
 * Unchecks the "Tất Cả" (all-time) checkbox first if it is checked, then
 * fills the two date inputs with Vietnamese dd/MM/yyyy format and clicks
 * the search button to trigger an ASP.NET postback.
 *
 * @param from  Start date (inclusive)
 * @param to    End date (inclusive)
 */
export async function setDateRange(page: Page, from: Date, to: Date): Promise<void> {
  const fmt = (d: Date): string => {
    const dd   = String(d.getDate()).padStart(2, "0");
    const mm   = String(d.getMonth() + 1).padStart(2, "0");
    const yyyy = String(d.getFullYear());
    return `${dd}/${mm}/${yyyy}`;
  };

  // Uncheck "Tất Cả" if it is ticked — otherwise the date inputs are disabled
  const cbkAll = page.locator('[name="cbk_all_ucDMDataManager2_Search1"]');
  if ((await cbkAll.count()) > 0 && (await cbkAll.isChecked().catch(() => false))) {
    await cbkAll.uncheck();
    await page.waitForLoadState("networkidle");
  }

  // Fill date inputs via JS to avoid datepicker widget interactions
  await page.evaluate(
    ([start, end]) => {
      const d = (globalThis as any).document;
      const s = d.getElementById("dp_ucDMDataManager2_Search1");
      const e = d.getElementById("dp_ucDMDataManager2_Search12");
      if (s) s.value = start;
      if (e) e.value = end;
    },
    [fmt(from), fmt(to)],
  );

  const searchBtn = page.locator('[name="ucDMDataManager2$Search1$btn_Search"]');
  if ((await searchBtn.count()) > 0) {
    await searchBtn.click();
    await page.waitForLoadState("networkidle");
    await waitForTableReady(page);
  }
}

// ── Sorting ────────────────────────────────────────────────────────────────────

/**
 * Sort the current list table by "Ngày tạo" descending (newest first).
 *
 * vietmis uses ASP.NET WebForms postback sorting: clicking a `<th>` once sorts
 * ascending, clicking again sorts descending. We click twice and wait for the
 * table to reload after each click.
 *
 * Call this AFTER clearDateRange() and BEFORE setMaxPageSize() so the page
 * size is applied to the already-sorted view.
 */
export async function sortByCreatedDateDesc(page: Page, svc = "page-helpers"): Promise<void> {
  const th = page.locator("th").filter({ hasText: "Ngày tạo" }).first();
  if ((await th.count()) === 0) {
    logger.warn(svc, `sortByCreatedDateDesc: "Ngày tạo" header not found — skipping sort`);
    return;
  }

  // First click → ascending; second click → descending (newest first)
  const postback1 = waitForPostback(page);
  await th.click();
  await postback1;
  const postback2 = waitForPostback(page);
  await th.click();
  await postback2;

  logger.info(svc, `Sorted by "Ngày tạo" descending (newest first)`);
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
