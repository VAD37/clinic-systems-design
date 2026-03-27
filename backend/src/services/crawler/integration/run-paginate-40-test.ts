/**
 * run-paginate-40-test.ts — Pagination smoke test: 40 items across 2 pages.
 *
 * Checks that goToPage(2) loads distinct records on both the patient list and
 * the prescription list. Does NOT call setMaxPageSize — uses whatever the site
 * defaults to (typically 20 rows), so 2 pages = ~40 items.
 *
 * CLI:
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-paginate-40-test.ts
 */

import { config } from "../../../shared/config";
import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage } from "../auth";
import { clearDateRange, extractTableRows, goToPage, readPagingState } from "../page-helpers";

const PATIENT_LIST_PATH = "/_a1_1-117_14-patient_2-1.html";
const PRESC_LIST_PATH = "/_a1_1-117_14-presc_2-1.html";
const TARGET_ITEMS = 40;

// ── Helpers ────────────────────────────────────────────────────────────────────

function extractCodes(rows: string[][], prefix: "BN" | "DT"): string[] {
  const seen = new Set<string>();
  const regex = new RegExp(`^${prefix}[0-9]{9,}$`);  // 9+ digits: YYMMDD(6) + seq(3+, grows past 999)
  for (const row of rows) {
    for (const cell of row) {
      const v = String(cell || "").trim();
      if (regex.test(v)) seen.add(v);
    }
  }
  return [...seen];
}

function assertCheck(label: string, pass: boolean, detail = ""): boolean {
  const icon = pass ? "PASS" : "FAIL";
  const suffix = detail ? ` | ${detail}` : "";
  console.log(`  [${icon}] ${label}${suffix}`);
  return pass;
}

// ── Scenarios ──────────────────────────────────────────────────────────────────

async function testList(
  page: import("playwright").Page,
  label: string,
  url: string,
  prefix: "BN" | "DT",
  needsClearDate: boolean,
): Promise<number> {
  let failed = 0;
  console.log(`\n── ${label} ──`);

  await page.goto(url, { waitUntil: "networkidle" });
  if (needsClearDate) {
    await clearDateRange(page);
    // ASP.NET UpdatePanel may repopulate the table asynchronously after networkidle;
    // wait until the tbody has at least one row before reading.
    await page.waitForFunction(
      `(function(){
        var t = document.querySelector("#dm_list_tbl tbody") || document.querySelector("table tbody");
        return t && t.querySelectorAll("tr").length > 0;
      })()`,
      { timeout: 10000 },
    ).catch(() => undefined); // non-fatal — extractTableRows will just show 0
  }
  // No setMaxPageSize — use site default (typically 20)

  const rowsP1 = await extractTableRows(page);
  const codesP1 = extractCodes(rowsP1, prefix);
  const stateP1 = await readPagingState(page);

  if (!assertCheck(
    `Page 1 loaded with rows`,
    rowsP1.length > 0,
    `rows=${rowsP1.length}, codes=${codesP1.length}, active=${stateP1.activePage}`,
  )) failed += 1;

  await goToPage(page, 2);
  const stateP2 = await readPagingState(page);
  const rowsP2 = await extractTableRows(page);
  const codesP2 = extractCodes(rowsP2, prefix);

  if (!assertCheck(
    `goToPage(2) reaches page 2`,
    stateP2.activePage === 2 || stateP2.pageInput === 2,
    `active=${stateP2.activePage}, input=${stateP2.pageInput}`,
  )) failed += 1;

  // Count codes in page 2 that were NOT in page 1
  const setP1 = new Set(codesP1);
  const newCodes = codesP2.filter((c) => !setP1.has(c));
  if (!assertCheck(
    `Page 2 has distinct ${prefix} codes`,
    newCodes.length > 0,
    `p1codes=${codesP1.length}, p2codes=${codesP2.length}, new=${newCodes.length}`,
  )) failed += 1;

  const totalItems = rowsP1.length + rowsP2.length;
  if (!assertCheck(
    `2 pages total items >= ${TARGET_ITEMS}`,
    totalItems >= TARGET_ITEMS,
    `p1=${rowsP1.length}, p2=${rowsP2.length}, total=${totalItems}`,
  )) failed += 1;

  return failed;
}

// ── Entry ──────────────────────────────────────────────────────────────────────

async function run(): Promise<void> {
  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  let totalFailed = 0;

  totalFailed += await testList(
    page,
    "Patient list (BN)",
    config.vietmis.baseUrl + PATIENT_LIST_PATH,
    "BN",
    false, // patient list has no date filter
  );

  totalFailed += await testList(
    page,
    "Prescription list (DT)",
    config.vietmis.baseUrl + PRESC_LIST_PATH,
    "DT",
    true, // prescription list has date filter — clear it
  );

  console.log(`\n${"─".repeat(45)}`);
  console.log(`Summary: ${totalFailed === 0 ? "ALL PASS" : `${totalFailed} FAILED`}`);
  console.log("─".repeat(45));

  await closeBrowser();
  if (totalFailed > 0) process.exit(1);
}

run().catch(async (err) => {
  console.error("[paginate-40-test] error:", err);
  await closeBrowser().catch(() => undefined);
  process.exit(1);
});
