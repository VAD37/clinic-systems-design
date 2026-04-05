/**
 * paginate-40.test.ts — Pagination smoke test: 40 items across 2 pages.
 *
 * Checks that goToPage(2) loads distinct records on both the patient list and
 * the prescription list. Uses site default page size (~20 rows), so 2 pages ≈ 40 items.
 */

import { describe, test, expect, afterAll } from "vitest";
import { getBrowserContext, closeBrowser } from "../../src/services/vietmis-crawler/browser";
import { getLoggedInPage } from "../../src/services/vietmis-crawler/auth";
import {
  clearDateRange,
  extractTableRows,
  goToPage,
  readPagingState,
} from "../../src/services/vietmis-crawler/page-helpers";
import { config } from "../../src/shared/config";

const PATIENT_LIST_PATH = "/_a1_1-117_14-patient_2-1.html";
const PRESC_LIST_PATH = "/_a1_1-117_14-presc_2-1.html";
const TARGET_ITEMS = 40;

function extractCodes(rows: string[][], prefix: "BN" | "DT"): string[] {
  const seen = new Set<string>();
  const regex = new RegExp(`^${prefix}[0-9]{9,}$`);
  for (const row of rows) {
    for (const cell of row) {
      const v = String(cell || "").trim();
      if (regex.test(v)) seen.add(v);
    }
  }
  return [...seen];
}

async function testList(
  page: import("playwright").Page,
  label: string,
  url: string,
  prefix: "BN" | "DT",
  needsClearDate: boolean,
): Promise<void> {
  await page.goto(url, { waitUntil: "networkidle" });

  if (needsClearDate) {
    await clearDateRange(page);
  }

  const rowsP1 = await extractTableRows(page);
  const codesP1 = extractCodes(rowsP1, prefix);
  expect(rowsP1.length, `${label}: page 1 should have rows`).toBeGreaterThan(0);

  await goToPage(page, 2);
  const stateP2 = await readPagingState(page);
  expect(
    stateP2.activePage === 2 || stateP2.pageInput === 2,
    `${label}: goToPage(2) should reach page 2`,
  ).toBe(true);

  const rowsP2 = await extractTableRows(page);
  const codesP2 = extractCodes(rowsP2, prefix);

  const setP1 = new Set(codesP1);
  const newCodes = codesP2.filter((c) => !setP1.has(c));
  expect(newCodes.length, `${label}: page 2 should have distinct ${prefix} codes`).toBeGreaterThan(0);

  const totalItems = rowsP1.length + rowsP2.length;
  expect(totalItems, `${label}: 2 pages total items`).toBeGreaterThanOrEqual(TARGET_ITEMS);
}

afterAll(async () => {
  await closeBrowser();
});

describe("paginate-40", () => {
  test("Patient list: 2 pages total >= 40 items", async () => {
    const context = await getBrowserContext();
    const page = await getLoggedInPage(context);

    await testList(
      page,
      "Patient list (BN)",
      config.vietmis.baseUrl + PATIENT_LIST_PATH,
      "BN",
      false,
    );
  }, 60_000);

  test("Prescription list: 2 pages total >= 40 items", async () => {
    const context = await getBrowserContext();
    const page = await getLoggedInPage(context);

    await testList(
      page,
      "Prescription list (DT)",
      config.vietmis.baseUrl + PRESC_LIST_PATH,
      "DT",
      true,
    );
  }, 60_000);
});
