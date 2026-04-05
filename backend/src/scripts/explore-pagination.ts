/**
 * explore-pagination.ts — Explore list pagination and page-size behavior.
 *
 * Logs:
 * 1) Patient list has no calendar controls and can move pages with unique BN codes.
 * 2) Prescription list has calendar controls, can set page-size to max (target 200),
 *    and can move pages with unique DT codes.
 * 3) goToPage fallback path works for non-visible page buttons (e.g. page 10).
 *
 * CLI:
 *   npx tsx --env-file=../.env src/scripts/explore-pagination.ts
 */

import { config } from "../shared/config";
import { getBrowserContext, closeBrowser } from "../services/vietmis-crawler/browser";
import { getLoggedInPage } from "../services/vietmis-crawler/auth";
import {
  clearDateRange,
  extractTableRows,
  getPageCount,
  goToPage,
  readPagingState,
  setMaxPageSize,
} from "../services/vietmis-crawler/page-helpers";
import { EXPECTED_PAGINATION } from "../services/vietmis-crawler/integration/pagination.expected";

const SVC = "pagination-explore";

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

  // Scenario A: patient list has no calendar controls and pagination changes data.
  console.log("\n── Scenario A: Patient list ────────────────────────");
  const patientUrl = `${config.vietmis.baseUrl}${EXPECTED_PAGINATION.patientListPath}`;
  await page.goto(patientUrl, { waitUntil: "networkidle" });

  const patientHasDateInput = (await page.locator("#dp_ucDMDataManager2_Search1").count()) > 0;
  const patientHasAllCheckbox = (await page.locator('[name="cbk_all_ucDMDataManager2_Search1"]').count()) > 0;
  console.log(`  Calendar controls: dateInput=${patientHasDateInput}, allCheckbox=${patientHasAllCheckbox}`);

  const patientSize = await setMaxPageSize(page, SVC);
  const patientPageCount = await getPageCount(page);
  console.log(`  Page count: ${patientPageCount}, page size: ${patientSize}`);

  const patientRowsP1 = await extractTableRows(page);
  const patientCodesP1 = extractCodesByPrefix(patientRowsP1, "BN");

  await goToPage(page, 2);
  const patientStateP2 = await readPagingState(page);
  const patientRowsP2 = await extractTableRows(page);
  const patientCodesP2 = extractCodesByPrefix(patientRowsP2, "BN");

  console.log(`  Page 2 state: active=${patientStateP2.activePage}, input=${patientStateP2.pageInput}`);

  const patientNewCodes = diffCount(patientCodesP1, patientCodesP2);
  console.log(`  New BN codes on page 2: ${patientNewCodes} (p1=${patientCodesP1.length}, p2=${patientCodesP2.length})`);

  // Scenario B: prescription page has calendar controls + page size 200 behavior.
  console.log("\n── Scenario B: Prescription list ───────────────────");
  const prescUrl = `${config.vietmis.baseUrl}${EXPECTED_PAGINATION.prescriptionListPath}`;
  await page.goto(prescUrl, { waitUntil: "networkidle" });

  const prescHasDateInput = (await page.locator("#dp_ucDMDataManager2_Search1").count()) > 0;
  const prescHasAllCheckbox = (await page.locator('[name="cbk_all_ucDMDataManager2_Search1"]').count()) > 0;
  console.log(`  Calendar controls: dateInput=${prescHasDateInput}, allCheckbox=${prescHasAllCheckbox}`);

  await clearDateRange(page);
  const prescSize = await setMaxPageSize(page, SVC);
  console.log(`  Max page size: ${prescSize} (target: ${EXPECTED_PAGINATION.pageSizeTarget})`);

  const prescRowsP1 = await extractTableRows(page);
  console.log(`  Page 1 rows: ${prescRowsP1.length}`);

  const prescCodesP1 = extractCodesByPrefix(prescRowsP1, "DT");
  await goToPage(page, 2);
  const prescStateP2 = await readPagingState(page);
  const prescRowsP2 = await extractTableRows(page);
  const prescCodesP2 = extractCodesByPrefix(prescRowsP2, "DT");

  console.log(`  Page 2 state: active=${prescStateP2.activePage}, input=${prescStateP2.pageInput}`);

  const prescNewCodes = diffCount(prescCodesP1, prescCodesP2);
  console.log(`  New DT codes on page 2: ${prescNewCodes} (p1=${prescCodesP1.length}, p2=${prescCodesP2.length})`);

  // Scenario C: fallback path for hidden page buttons (e.g. page 10) if available.
  console.log("\n── Scenario C: goToPage fallback (page 10) ─────────");
  const totalPages = await getPageCount(page);
  if (totalPages >= 10) {
    await goToPage(page, 10);
    const state10 = await readPagingState(page);
    console.log(`  Page 10 state: active=${state10.activePage}, input=${state10.pageInput}`);
  } else {
    console.log(`  [SKIP] totalPages=${totalPages} (< 10)`);
  }

  await closeBrowser();
  console.log("\nDone.");
}

run().catch(async (err) => {
  console.error(`[explore-pagination] error:`, err);
  await closeBrowser().catch(() => undefined);
  process.exit(1);
});
