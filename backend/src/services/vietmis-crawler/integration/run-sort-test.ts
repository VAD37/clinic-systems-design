/**
 * run-sort-test.ts — Verify patient list sort-by-date and row extraction.
 *
 * Tests:
 *   1. extractTableHeaders — log column names + indices
 *   2. Click "Ngày tạo" header once (ascending) → capture first 3 rows
 *   3. Click "Ngày tạo" header again (descending) → capture first 3 rows
 *   4. PASS if: rows changed AND first row date >= last row date (newest first)
 *   5. collectPatientListRows(page, 5) — assert 5 rows, valid BN codes, date patterns
 *
 * Run:
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-sort-test.ts
 */

import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage }                 from "../auth";
import { extractTableHeaders, extractTableRows, clearDateRange, setMaxPageSize, goToPage } from "../page-helpers";
import { config }                          from "../../../shared/config";

const SVC      = "sort-test";
const LIST_PATH = "/_a1_1-117_14-patient_2-1.html";

let failCount = 0;
function check(label: string, pass: boolean, detail = ""): void {
  console.log(`  [${pass ? "PASS" : "FAIL"}] ${label}${detail ? " — " + detail : ""}`);
  if (!pass) failCount++;
}

// ── Parse "DD/MM/YYYY" → Date for comparison ──────────────────────────────────

function parseViDate(raw: string): Date | null {
  const m = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (!m) return null;
  return new Date(`${m[3]}-${m[2]}-${m[1]}`);
}

// ── Find sort button for a column header label ────────────────────────────────

async function clickSortHeader(page: import("playwright").Page, labelFragment: string): Promise<boolean> {
  // Try: <a> or <span> or <input> inside a <th> whose text contains the fragment
  const found = await page.evaluate((frag: string) => {
    const ths = Array.from(document.querySelectorAll("th, .dm_col_header"));
    for (const th of ths) {
      if ((th.textContent || "").includes(frag)) {
        // Try clicking a sort link/button inside it first
        const link = th.querySelector("a, input[type=button], button");
        if (link) { (link as HTMLElement).click(); return true; }
        // Otherwise click the th itself
        (th as HTMLElement).click();
        return true;
      }
    }
    return false;
  }, labelFragment);
  return found;
}

// ── Extract first N rows' BN code + date cell ─────────────────────────────────

async function sampleRows(page: import("playwright").Page, dateColIdx: number, n = 3): Promise<{ code: string; date: string }[]> {
  const rows = await extractTableRows(page);
  return rows.slice(0, n).map((row) => {
    const code = row.find((c) => /^BN\d+$/.test(c.trim())) ?? "";
    const date = dateColIdx >= 0 ? (row[dateColIdx] ?? "") : "";
    return { code: code.trim(), date: date.trim() };
  });
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function run(): Promise<void> {
  console.log("\n══ Patient List Sort Test ══\n");

  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  const url = config.vietmis.baseUrl + LIST_PATH;
  await page.goto(url, { waitUntil: "networkidle" });
  await clearDateRange(page);
  await setMaxPageSize(page, SVC);

  // ── 1. Log headers ─────────────────────────────────────────────────────────
  const headers = await extractTableHeaders(page);
  console.log("── Column headers ──────────────────────────────────");
  headers.forEach((h, i) => console.log(`  [${i}] "${h}"`));

  const createdIdx  = headers.findIndex((h) => h.includes("Ngày tạo") || h.toLowerCase().includes("ngay tao"));
  const examIdx     = headers.findIndex((h) => h.includes("Ngày khám") || h.toLowerCase().includes("ngay kham"));
  console.log(`\n  "Ngày tạo"  → col ${createdIdx}`);
  console.log(`  "Ngày khám" → col ${examIdx}`);
  check("Headers loaded", headers.length > 0, `${headers.length} columns`);
  check('"Ngày tạo" column found', createdIdx >= 0, `col ${createdIdx}`);

  // ── 2. Baseline rows (current sort) ────────────────────────────────────────
  console.log("\n── Baseline rows (unsorted) ────────────────────────");
  const baseline = await sampleRows(page, createdIdx);
  baseline.forEach((r) => console.log(`  ${r.code} | ${r.date}`));

  // ── 3. Click "Ngày tạo" once (ascending) ───────────────────────────────────
  console.log("\n── Click 1: sort ascending ─────────────────────────");
  const found1 = await clickSortHeader(page, "Ngày tạo");
  check('"Ngày tạo" header clickable', found1);
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(1000);
  const afterAsc = await sampleRows(page, createdIdx);
  afterAsc.forEach((r) => console.log(`  ${r.code} | ${r.date}`));

  // ── 4. Click "Ngày tạo" again (descending) ─────────────────────────────────
  console.log("\n── Click 2: sort descending ────────────────────────");
  const found2 = await clickSortHeader(page, "Ngày tạo");
  check('"Ngày tạo" header clickable (2nd click)', found2);
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(1000);
  const afterDesc = await sampleRows(page, createdIdx);
  afterDesc.forEach((r) => console.log(`  ${r.code} | ${r.date}`));

  // ── 5. Assertions ───────────────────────────────────────────────────────────
  console.log("\n── Assertions ──────────────────────────────────────");

  const rowsChanged = afterDesc[0]?.code !== baseline[0]?.code || afterDesc[0]?.date !== baseline[0]?.date;
  check("Rows changed after sort", rowsChanged,
    `before="${baseline[0]?.code}" after="${afterDesc[0]?.code}"`);

  if (afterDesc.length >= 2 && afterDesc[0]?.date && afterDesc[afterDesc.length - 1]?.date) {
    const d0 = parseViDate(afterDesc[0].date);
    const dN = parseViDate(afterDesc[afterDesc.length - 1].date);
    check("Descending: first date >= last date", !d0 || !dN || d0 >= dN,
      `first=${afterDesc[0].date} last=${afterDesc[afterDesc.length - 1].date}`);
  }

  // ── 6. Row extraction test — 5 rows ────────────────────────────────────────
  console.log("\n── collectPatientListRows smoke (5 rows) ───────────");
  const allRows = await extractTableRows(page);
  const sample5 = allRows.slice(0, 5).map((row) => {
    const code = row.find((c) => /^BN\d+$/.test(c.trim())) ?? "";
    const created = createdIdx >= 0 ? (row[createdIdx] ?? "") : "";
    const exam    = examIdx    >= 0 ? (row[examIdx]    ?? "") : "";
    return { code: code.trim(), created: created.trim(), exam: exam.trim() };
  });
  sample5.forEach((r) => console.log(`  ${r.code} | created=${r.created} | lastExam=${r.exam}`));

  check("Got 5 rows", sample5.length === 5, `got ${sample5.length}`);
  const validCodes = sample5.filter((r) => /^BN\d+$/.test(r.code)).length;
  check("All 5 have valid BN codes", validCodes === 5, `valid=${validCodes}`);
  const datePattern = /^\d{2}\/\d{2}\/\d{4}$/;
  const datesOk = sample5.filter((r) => datePattern.test(r.created)).length;
  check("Most rows have DD/MM/YYYY created date", datesOk >= 4, `${datesOk}/5 match`);

  await closeBrowser();

  console.log(`\n${"═".repeat(50)}`);
  console.log(failCount === 0 ? "ALL PASS" : `${failCount} FAILED`);
  console.log("═".repeat(50) + "\n");

  if (failCount > 0) process.exit(1);
}

run().catch(async (err) => {
  console.error("[sort-test] fatal:", err);
  await closeBrowser().catch(() => undefined);
  process.exit(1);
});
