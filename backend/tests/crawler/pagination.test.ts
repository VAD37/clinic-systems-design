/**
 * pagination.test.ts — Integration test for list pagination and page-size behavior.
 *
 * Validates patient/prescription list pagination, calendar controls, and goToPage fallback.
 * Requires a live vietmis site via Playwright browser automation.
 */

import { describe, test, expect, afterAll } from "vitest";
import { getBrowserContext, closeBrowser } from "../../src/services/vietmis-crawler/browser";
import { getLoggedInPage } from "../../src/services/vietmis-crawler/auth";
import {
  clearDateRange,
  extractTableRows,
  getPageCount,
  goToPage,
  readPagingState,
  setMaxPageSize,
} from "../../src/services/vietmis-crawler/page-helpers";
import { EXPECTED_PAGINATION } from "./fixtures/pagination.expected";
import { config } from "../../src/shared/config";

const SVC = "pagination-test";

function extractCodesByPrefix(rows: string[][], prefix: "BN" | "DT"): string[] {
  const seen = new Set<string>();
  const regex = new RegExp(`^${prefix}[0-9]{9,}$`);
  for (const row of rows) {
    for (const cell of row) {
      const value = String(cell || "").trim();
      if (regex.test(value)) seen.add(value);
    }
  }
  return [...seen];
}

function diffCount(a: string[], b: string[]): number {
  const setA = new Set(a);
  let count = 0;
  for (const item of b) {
    if (!setA.has(item)) count += 1;
  }
  return count;
}

afterAll(async () => {
  await closeBrowser();
});

describe("pagination", () => {
  describe("patient list: no calendar controls, pages have unique BN codes", () => {
    test("patient page has no calendar controls", async () => {
      const context = await getBrowserContext();
      const page = await getLoggedInPage(context);

      const patientUrl = `${config.vietmis.baseUrl}${EXPECTED_PAGINATION.patientListPath}`;
      await page.goto(patientUrl, { waitUntil: "networkidle" });

      const hasDateInput = (await page.locator("#dp_ucDMDataManager2_Search1").count()) > 0;
      const hasAllCheckbox = (await page.locator('[name="cbk_all_ucDMDataManager2_Search1"]').count()) > 0;

      expect(hasDateInput).toBe(EXPECTED_PAGINATION.patientHasCalendarControls);
      expect(hasAllCheckbox).toBe(EXPECTED_PAGINATION.patientHasCalendarControls);
    }, 60_000);

    test("patient list page 2 has new BN codes", async () => {
      const context = await getBrowserContext();
      const page = await getLoggedInPage(context);

      const patientUrl = `${config.vietmis.baseUrl}${EXPECTED_PAGINATION.patientListPath}`;
      await page.goto(patientUrl, { waitUntil: "networkidle" });

      await setMaxPageSize(page, SVC);
      const pageCount = await getPageCount(page);
      expect(pageCount).toBeGreaterThanOrEqual(2);

      const rowsP1 = await extractTableRows(page);
      const codesP1 = extractCodesByPrefix(rowsP1, "BN");

      await goToPage(page, 2);
      const stateP2 = await readPagingState(page);
      expect(stateP2.activePage === 2 || stateP2.pageInput === 2).toBe(true);

      const rowsP2 = await extractTableRows(page);
      const codesP2 = extractCodesByPrefix(rowsP2, "BN");
      const newCodes = diffCount(codesP1, codesP2);

      expect(newCodes).toBeGreaterThanOrEqual(EXPECTED_PAGINATION.minUniquePatientCodesAcross2Pages);
    }, 60_000);
  });

  describe("prescription list: calendar controls, page-size 200, pages have unique DT codes", () => {
    test("prescription page has calendar controls", async () => {
      const context = await getBrowserContext();
      const page = await getLoggedInPage(context);

      const prescUrl = `${config.vietmis.baseUrl}${EXPECTED_PAGINATION.prescriptionListPath}`;
      await page.goto(prescUrl, { waitUntil: "networkidle" });

      const hasDateInput = (await page.locator("#dp_ucDMDataManager2_Search1").count()) > 0;
      const hasAllCheckbox = (await page.locator('[name="cbk_all_ucDMDataManager2_Search1"]').count()) > 0;

      expect(hasDateInput).toBe(EXPECTED_PAGINATION.prescriptionHasCalendarControls);
      expect(hasAllCheckbox).toBe(EXPECTED_PAGINATION.prescriptionHasCalendarControls);
    }, 60_000);

    test("prescription page-size reaches target 200", async () => {
      const context = await getBrowserContext();
      const page = await getLoggedInPage(context);

      const prescUrl = `${config.vietmis.baseUrl}${EXPECTED_PAGINATION.prescriptionListPath}`;
      await page.goto(prescUrl, { waitUntil: "networkidle" });
      await clearDateRange(page);

      const prescSize = await setMaxPageSize(page, SVC);
      expect(prescSize).toBeGreaterThanOrEqual(EXPECTED_PAGINATION.pageSizeTarget);

      const rows = await extractTableRows(page);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThanOrEqual(prescSize);
    }, 60_000);

    test("prescription page 2 has new DT codes", async () => {
      const context = await getBrowserContext();
      const page = await getLoggedInPage(context);

      const prescUrl = `${config.vietmis.baseUrl}${EXPECTED_PAGINATION.prescriptionListPath}`;
      await page.goto(prescUrl, { waitUntil: "networkidle" });
      await clearDateRange(page);
      await setMaxPageSize(page, SVC);

      const rowsP1 = await extractTableRows(page);
      const codesP1 = extractCodesByPrefix(rowsP1, "DT");

      await goToPage(page, 2);
      const stateP2 = await readPagingState(page);
      expect(stateP2.activePage === 2 || stateP2.pageInput === 2).toBe(true);

      const rowsP2 = await extractTableRows(page);
      const codesP2 = extractCodesByPrefix(rowsP2, "DT");
      const newCodes = diffCount(codesP1, codesP2);

      expect(newCodes).toBeGreaterThanOrEqual(EXPECTED_PAGINATION.minUniquePrescriptionCodesAcross2Pages);
    }, 60_000);
  });

  describe("goToPage fallback for page 10", () => {
    test("navigates to page 10 if enough pages exist", async () => {
      const context = await getBrowserContext();
      const page = await getLoggedInPage(context);

      const prescUrl = `${config.vietmis.baseUrl}${EXPECTED_PAGINATION.prescriptionListPath}`;
      await page.goto(prescUrl, { waitUntil: "networkidle" });
      await clearDateRange(page);

      const totalPages = await getPageCount(page);
      if (totalPages < 10) {
        console.log(`[SKIP] goToPage fallback test | totalPages=${totalPages} (< 10)`);
        return;
      }

      await goToPage(page, 10);
      const state10 = await readPagingState(page);
      expect(state10.activePage === 10 || state10.pageInput === 10).toBe(true);
    }, 60_000);
  });
});
