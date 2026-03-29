/**
 * run-fields-log-test.ts — Crawler-only log test for BN260225002 date fields.
 *
 * Purpose:
 *   Verify that createdDateRaw and lastExamDateRaw are correctly extracted from
 *   the patient list page and flow into the scraped PatientListRow.
 *   No DB. No MinIO. Just log output + format assertions.
 *
 * Uses BN260225002 as the canonical scratch-space patient.
 *
 * Output:
 *   JSON log of PatientListRow for BN260225002
 *   PASS/FAIL per assertion
 *
 * Run:
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-fields-log-test.ts
 */

import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage }                 from "../auth";
import { collectPatientListRows }          from "../patient-detail";
import type { PatientListRow }             from "../patient-detail";

const TEST_CODE = "BN260225002";
const DATE_RE   = /^\d{2}\/\d{2}\/\d{4}$/;  // DD/MM/YYYY

let failCount = 0;
function check(label: string, pass: boolean, detail = ""): void {
  const mark = pass ? "PASS" : "FAIL";
  console.log(`  [${mark}] ${label}${detail ? " — " + detail : ""}`);
  if (!pass) failCount++;
}

async function run(): Promise<void> {
  console.log("\n══ Fields Log Test — BN260225002 ══\n");

  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  // ── 1. Collect list rows (first page only is enough to find BN260225002) ──────
  console.log("── Collecting patient list rows ────────────────────");
  const rows = await collectPatientListRows(page);
  const row: PatientListRow | undefined = rows.find((r) => r.code === TEST_CODE);

  // ── 2. Log raw row data ──────────────────────────────────────────────────────
  console.log("\n── PatientListRow for BN260225002 ──────────────────");
  if (row) {
    console.log(JSON.stringify(row, null, 2));
  } else {
    console.log("  (not found in list)");
  }

  // ── 3. Assertions ────────────────────────────────────────────────────────────
  console.log("\n── Assertions ──────────────────────────────────────");

  check(`${TEST_CODE} found in patient list`, !!row, row ? "ok" : "missing from list");

  if (row) {
    check(
      "createdDateRaw is non-empty",
      row.createdDateRaw.length > 0,
      `got: "${row.createdDateRaw}"`,
    );
    check(
      "createdDateRaw matches DD/MM/YYYY",
      DATE_RE.test(row.createdDateRaw),
      `got: "${row.createdDateRaw}"`,
    );
    check(
      "lastExamDateRaw is non-empty",
      row.lastExamDateRaw.length > 0,
      `got: "${row.lastExamDateRaw}"`,
    );
    check(
      "lastExamDateRaw matches DD/MM/YYYY",
      DATE_RE.test(row.lastExamDateRaw),
      `got: "${row.lastExamDateRaw}"`,
    );
    // Sanity: dates should be plausible (after 01/01/2020)
    const createdYear = Number.parseInt(row.createdDateRaw.slice(6, 10), 10);
    const examYear    = Number.parseInt(row.lastExamDateRaw.slice(6, 10), 10);
    check("createdDateRaw year >= 2020", createdYear >= 2020, `year=${createdYear}`);
    check("lastExamDateRaw year >= 2020", examYear    >= 2020, `year=${examYear}`);
  }

  await closeBrowser();

  console.log(`\n${"═".repeat(50)}`);
  console.log(failCount === 0 ? "ALL PASS" : `${failCount} FAILED`);
  console.log("═".repeat(50) + "\n");

  if (failCount > 0) process.exit(1);
}

run().catch(async (err) => {
  console.error("[fields-log-test] fatal:", err);
  await closeBrowser().catch(() => undefined);
  process.exit(1);
});
