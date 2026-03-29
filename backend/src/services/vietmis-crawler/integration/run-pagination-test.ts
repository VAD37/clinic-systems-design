/**
 * run-pagination-test.ts — Integration test for list pagination and page-size behavior.
 *
 * Validates:
 * 1) Patient list has no calendar controls and can move pages with unique BN codes.
 * 2) Prescription list has calendar controls, can set page-size to max (target 200),
 *    and can move pages with unique DT codes.
 * 3) goToPage fallback path works for non-visible page buttons (e.g. page 10).
 *
 * CLI:
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-pagination-test.ts
 */

import { config } from "../../../shared/config";
import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage } from "../auth";
import {
  clearDateRange,
  extractTableRows,
  getPageCount,
  goToPage,
  readPagingState,
  setMaxPageSize,
} from "../page-helpers";
import { EXPECTED_PAGINATION } from "./pagination.expected";

const SVC = "pagination-test";

function assertCheck(label: string, pass: boolean, detail = ""): boolean {
  const icon = pass ? "PASS" : "FAIL";
  const suffix = detail ? ` | ${detail}` : "";
  console.log(`[${icon}] ${label}${suffix}`);
  return pass;
}

function extractCodesByPrefix(rows: string[][], prefix: "BN" | "DT"): string[] {
  const seen = new Set<string>();
  const regex = new RegExp(`^${prefix}[0-9]{9,}$`);  // 9+ digits: YYMMDD(6) + seq(3+, grows past 999)

  for (const row of rows) {
    for (const cell of row) {
      const value = String(cell || "").trim();
      if (regex.test(value)) {
        seen.add(value);
      }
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

async function run(): Promise<void> {
  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  let failed = 0;

  // Scenario A: patient list has no calendar controls and pagination changes data.
  const patientUrl = `${config.vietmis.baseUrl}${EXPECTED_PAGINATION.patientListPath}`;
  await page.goto(patientUrl, { waitUntil: "networkidle" });

  const patientHasDateInput = (await page.locator("#dp_ucDMDataManager2_Search1").count()) > 0;
  const patientHasAllCheckbox = (await page.locator('[name="cbk_all_ucDMDataManager2_Search1"]').count()) > 0;
  if (!assertCheck(
    "Patient page calendar controls absent",
    patientHasDateInput === EXPECTED_PAGINATION.patientHasCalendarControls
      && patientHasAllCheckbox === EXPECTED_PAGINATION.patientHasCalendarControls,
    `dateInput=${patientHasDateInput}, allCheckbox=${patientHasAllCheckbox}`,
  )) failed += 1;

  const patientSize = await setMaxPageSize(page, SVC);
  const patientPageCount = await getPageCount(page);
  if (!assertCheck("Patient list has at least 2 pages", patientPageCount >= 2, `pages=${patientPageCount}`)) failed += 1;

  const patientRowsP1 = await extractTableRows(page);
  const patientCodesP1 = extractCodesByPrefix(patientRowsP1, "BN");

  await goToPage(page, 2);
  const patientStateP2 = await readPagingState(page);
  const patientRowsP2 = await extractTableRows(page);
  const patientCodesP2 = extractCodesByPrefix(patientRowsP2, "BN");

  if (!assertCheck("Patient goToPage reaches page 2", patientStateP2.activePage === 2 || patientStateP2.pageInput === 2,
    `active=${patientStateP2.activePage}, input=${patientStateP2.pageInput}`)) failed += 1;

  const patientNewCodes = diffCount(patientCodesP1, patientCodesP2);
  if (!assertCheck(
    "Patient page 2 has new BN codes",
    patientNewCodes >= EXPECTED_PAGINATION.minUniquePatientCodesAcross2Pages,
    `newCodes=${patientNewCodes}, p1=${patientCodesP1.length}, p2=${patientCodesP2.length}, pageSize=${patientSize}`,
  )) failed += 1;

  // Scenario B: prescription page has calendar controls + page size 200 behavior.
  const prescUrl = `${config.vietmis.baseUrl}${EXPECTED_PAGINATION.prescriptionListPath}`;
  await page.goto(prescUrl, { waitUntil: "networkidle" });

  const prescHasDateInput = (await page.locator("#dp_ucDMDataManager2_Search1").count()) > 0;
  const prescHasAllCheckbox = (await page.locator('[name="cbk_all_ucDMDataManager2_Search1"]').count()) > 0;
  if (!assertCheck(
    "Prescription page calendar controls present",
    prescHasDateInput === EXPECTED_PAGINATION.prescriptionHasCalendarControls
      && prescHasAllCheckbox === EXPECTED_PAGINATION.prescriptionHasCalendarControls,
    `dateInput=${prescHasDateInput}, allCheckbox=${prescHasAllCheckbox}`,
  )) failed += 1;

  await clearDateRange(page);
  const prescSize = await setMaxPageSize(page, SVC);
  if (!assertCheck(
    "Prescription max page-size reaches target 200",
    prescSize >= EXPECTED_PAGINATION.pageSizeTarget,
    `selectedSize=${prescSize}`,
  )) failed += 1;

  const prescRowsP1 = await extractTableRows(page);
  if (!assertCheck(
    "Prescription rendered row count is within selected page-size",
    prescRowsP1.length > 0 && prescRowsP1.length <= prescSize,
    `rows=${prescRowsP1.length}, selectedSize=${prescSize}`,
  )) failed += 1;

  const prescCodesP1 = extractCodesByPrefix(prescRowsP1, "DT");
  await goToPage(page, 2);
  const prescStateP2 = await readPagingState(page);
  const prescRowsP2 = await extractTableRows(page);
  const prescCodesP2 = extractCodesByPrefix(prescRowsP2, "DT");

  if (!assertCheck("Prescription goToPage reaches page 2", prescStateP2.activePage === 2 || prescStateP2.pageInput === 2,
    `active=${prescStateP2.activePage}, input=${prescStateP2.pageInput}`)) failed += 1;

  const prescNewCodes = diffCount(prescCodesP1, prescCodesP2);
  if (!assertCheck(
    "Prescription page 2 has new DT codes",
    prescNewCodes >= EXPECTED_PAGINATION.minUniquePrescriptionCodesAcross2Pages,
    `newCodes=${prescNewCodes}, p1=${prescCodesP1.length}, p2=${prescCodesP2.length}`,
  )) failed += 1;

  // Scenario C: fallback path for hidden page buttons (e.g. page 10) if available.
  const totalPages = await getPageCount(page);
  if (totalPages >= 10) {
    await goToPage(page, 10);
    const state10 = await readPagingState(page);
    if (!assertCheck("goToPage fallback reaches page 10", state10.activePage === 10 || state10.pageInput === 10,
      `active=${state10.activePage}, input=${state10.pageInput}`)) failed += 1;
  } else {
    console.log(`[SKIP] goToPage fallback test | totalPages=${totalPages} (< 10)`);
  }

  console.log(`\nSummary: ${failed === 0 ? "PASS" : "FAIL"} | failed checks: ${failed}`);

  await closeBrowser();
  if (failed > 0) process.exit(1);
}

run().catch(async (err) => {
  console.error(`[${SVC}] runner error:`, err);
  await closeBrowser().catch(() => undefined);
  process.exit(1);
});
