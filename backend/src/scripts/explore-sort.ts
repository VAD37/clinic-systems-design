/**
 * explore-sort.ts — Explore patient list sort-by-date and row extraction.
 *
 * Logs:
 *   1. extractTableHeaders — log column names + indices
 *   2. Click "Ngày tạo" header once (ascending) → capture first 3 rows
 *   3. Click "Ngày tạo" header again (descending) → capture first 3 rows
 *   4. Log whether rows changed AND first row date >= last row date (newest first)
 *   5. collectPatientListRows(page, 5) — log 5 rows, valid BN codes, date patterns
 *
 * Run:
 *   npx tsx --env-file=../.env src/scripts/explore-sort.ts
 */

import { getBrowserContext, closeBrowser } from "../services/vietmis-crawler/browser";
import { getLoggedInPage }                 from "../services/vietmis-crawler/auth";
import { extractTableHeaders, extractTableRows, clearDateRange, setMaxPageSize } from "../services/vietmis-crawler/page-helpers";
import { config }                          from "../shared/config";

const SVC      = "sort-explore";
const LIST_PATH = "/_a1_1-117_14-patient_2-1.html";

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
  console.log("\n══ Patient List Sort Explorer ══\n");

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
  console.log(`  Headers loaded: ${headers.length} columns`);
  console.log(`  "Ngày tạo" column found: col ${createdIdx}`);

  // ── 2. Baseline rows (current sort) ────────────────────────────────────────
  console.log("\n── Baseline rows (unsorted) ────────────────────────");
  const baseline = await sampleRows(page, createdIdx);
  baseline.forEach((r) => console.log(`  ${r.code} | ${r.date}`));

  // ── 3. Click "Ngày tạo" once (ascending) ───────────────────────────────────
  console.log("\n── Click 1: sort ascending ─────────────────────────");
  const found1 = await clickSortHeader(page, "Ngày tạo");
  console.log(`  "Ngày tạo" header clickable: ${found1}`);
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(1000);
  const afterAsc = await sampleRows(page, createdIdx);
  afterAsc.forEach((r) => console.log(`  ${r.code} | ${r.date}`));

  // ── 4. Click "Ngày tạo" again (descending) ─────────────────────────────────
  console.log("\n── Click 2: sort descending ────────────────────────");
  const found2 = await clickSortHeader(page, "Ngày tạo");
  console.log(`  "Ngày tạo" header clickable (2nd click): ${found2}`);
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(1000);
  const afterDesc = await sampleRows(page, createdIdx);
  afterDesc.forEach((r) => console.log(`  ${r.code} | ${r.date}`));

  // ── 5. Observations ─────────────────────────────────────────────────────────
  console.log("\n── Observations ────────────────────────────────────");

  const rowsChanged = afterDesc[0]?.code !== baseline[0]?.code || afterDesc[0]?.date !== baseline[0]?.date;
  console.log(`  Rows changed after sort: ${rowsChanged} (before="${baseline[0]?.code}" after="${afterDesc[0]?.code}")`);

  if (afterDesc.length >= 2 && afterDesc[0]?.date && afterDesc[afterDesc.length - 1]?.date) {
    const d0 = parseViDate(afterDesc[0].date);
    const dN = parseViDate(afterDesc[afterDesc.length - 1].date);
    const descOk = !d0 || !dN || d0 >= dN;
    console.log(`  Descending order: first=${afterDesc[0].date} last=${afterDesc[afterDesc.length - 1].date} ok=${descOk}`);
  }

  // ── 6. Row extraction — 5 rows ────────────────────────────────────────────
  console.log("\n── collectPatientListRows smoke (5 rows) ───────────");
  const allRows = await extractTableRows(page);
  const sample5 = allRows.slice(0, 5).map((row) => {
    const code = row.find((c) => /^BN\d+$/.test(c.trim())) ?? "";
    const created = createdIdx >= 0 ? (row[createdIdx] ?? "") : "";
    const exam    = examIdx    >= 0 ? (row[examIdx]    ?? "") : "";
    return { code: code.trim(), created: created.trim(), exam: exam.trim() };
  });
  sample5.forEach((r) => console.log(`  ${r.code} | created=${r.created} | lastExam=${r.exam}`));

  console.log(`  Got ${sample5.length} rows`);
  const validCodes = sample5.filter((r) => /^BN\d+$/.test(r.code)).length;
  console.log(`  Valid BN codes: ${validCodes}/5`);
  const datePattern = /^\d{2}\/\d{2}\/\d{4}$/;
  const datesOk = sample5.filter((r) => datePattern.test(r.created)).length;
  console.log(`  DD/MM/YYYY created dates: ${datesOk}/5`);

  await closeBrowser();
  console.log("\nDone.");
}

run().catch(async (err) => {
  console.error("[explore-sort] fatal:", err);
  await closeBrowser().catch(() => undefined);
  process.exit(1);
});
