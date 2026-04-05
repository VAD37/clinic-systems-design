/**
 * sort.test.ts — Verify patient list sort-by-date and row extraction.
 *
 * Tests column headers, sort toggling, descending order, and row extraction.
 */

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { getBrowserContext, closeBrowser } from "../../src/services/vietmis-crawler/browser";
import { getLoggedInPage } from "../../src/services/vietmis-crawler/auth";
import { extractTableHeaders, extractTableRows, clearDateRange, setMaxPageSize } from "../../src/services/vietmis-crawler/page-helpers";
import { config } from "../../src/shared/config";
import type { Page } from "playwright";

const SVC = "sort-test";
const LIST_PATH = "/_a1_1-117_14-patient_2-1.html";

// ── Helpers ───────────────────────────────────────────────────────────────────

function parseViDate(raw: string): Date | null {
  const m = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (!m) return null;
  return new Date(`${m[3]}-${m[2]}-${m[1]}`);
}

async function clickSortHeader(page: Page, labelFragment: string): Promise<boolean> {
  return page.evaluate((frag: string) => {
    const ths = Array.from(document.querySelectorAll("th, .dm_col_header"));
    for (const th of ths) {
      if ((th.textContent || "").includes(frag)) {
        const link = th.querySelector("a, input[type=button], button");
        if (link) { (link as HTMLElement).click(); return true; }
        (th as HTMLElement).click();
        return true;
      }
    }
    return false;
  }, labelFragment);
}

async function sampleRows(page: Page, dateColIdx: number, n = 3): Promise<{ code: string; date: string }[]> {
  const rows = await extractTableRows(page);
  return rows.slice(0, n).map((row) => {
    const code = row.find((c) => /^BN\d+$/.test(c.trim())) ?? "";
    const date = dateColIdx >= 0 ? (row[dateColIdx] ?? "") : "";
    return { code: code.trim(), date: date.trim() };
  });
}

let page: Page;
let headers: string[];
let createdIdx: number;
let examIdx: number;

describe("patient list sort", () => {
  beforeAll(async () => {
    const context = await getBrowserContext();
    page = await getLoggedInPage(context);

    const url = config.vietmis.baseUrl + LIST_PATH;
    await page.goto(url, { waitUntil: "networkidle" });
    await clearDateRange(page);
    await setMaxPageSize(page, SVC);

    headers = await extractTableHeaders(page);
    createdIdx = headers.findIndex((h) => h.includes("Ngày tạo") || h.toLowerCase().includes("ngay tao"));
    examIdx = headers.findIndex((h) => h.includes("Ngày khám") || h.toLowerCase().includes("ngay kham"));
  }, 60_000);

  afterAll(async () => {
    await closeBrowser();
  });

  test("column headers load and contain 'Ngày tạo'", () => {
    expect(headers.length).toBeGreaterThan(0);
    expect(createdIdx).toBeGreaterThanOrEqual(0);
  });

  test("sort changes rows when clicking 'Ngày tạo'", async () => {
    const baseline = await sampleRows(page, createdIdx);

    // Click once (ascending)
    const found1 = await clickSortHeader(page, "Ngày tạo");
    expect(found1).toBe(true);
    await page.waitForLoadState("networkidle").catch(() => undefined);
    await page.waitForTimeout(1000);

    // Click again (descending)
    const found2 = await clickSortHeader(page, "Ngày tạo");
    expect(found2).toBe(true);
    await page.waitForLoadState("networkidle").catch(() => undefined);
    await page.waitForTimeout(1000);

    const afterDesc = await sampleRows(page, createdIdx);
    const rowsChanged = afterDesc[0]?.code !== baseline[0]?.code || afterDesc[0]?.date !== baseline[0]?.date;
    expect(rowsChanged).toBe(true);
  }, 30_000);

  test("descending sort: first date >= last date", async () => {
    const afterDesc = await sampleRows(page, createdIdx);
    if (afterDesc.length >= 2 && afterDesc[0]?.date && afterDesc[afterDesc.length - 1]?.date) {
      const d0 = parseViDate(afterDesc[0].date);
      const dN = parseViDate(afterDesc[afterDesc.length - 1].date);
      if (d0 && dN) {
        expect(d0.getTime()).toBeGreaterThanOrEqual(dN.getTime());
      }
    }
  });

  test("row extraction: 5 rows with valid BN codes and dates", async () => {
    const allRows = await extractTableRows(page);
    const sample5 = allRows.slice(0, 5).map((row) => {
      const code = row.find((c) => /^BN\d+$/.test(c.trim())) ?? "";
      const created = createdIdx >= 0 ? (row[createdIdx] ?? "") : "";
      return { code: code.trim(), created: created.trim() };
    });

    expect(sample5.length).toBe(5);

    const validCodes = sample5.filter((r) => /^BN\d+$/.test(r.code)).length;
    expect(validCodes).toBe(5);

    const datePattern = /^\d{2}\/\d{2}\/\d{4}$/;
    const datesOk = sample5.filter((r) => datePattern.test(r.created)).length;
    expect(datesOk).toBeGreaterThanOrEqual(4);
  });
});
