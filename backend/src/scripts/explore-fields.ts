/**
 * explore-fields.ts — Log date fields for BN260225002 from patient list.
 *
 * Purpose:
 *   Verify that createdDateRaw and lastExamDateRaw are correctly extracted from
 *   the patient list page and flow into the scraped PatientListRow.
 *   No DB. No MinIO. Just log output.
 *
 * Uses BN260225002 as the canonical scratch-space patient.
 *
 * Run:
 *   npx tsx --env-file=../.env src/scripts/explore-fields.ts
 */

import { getBrowserContext, closeBrowser } from "../services/vietmis-crawler/browser";
import { getLoggedInPage }                 from "../services/vietmis-crawler/auth";
import { collectPatientListRows }          from "../services/vietmis-crawler/patient-detail";
import type { PatientListRow }             from "../services/vietmis-crawler/patient-detail";

const TEST_CODE = "BN260225002";
const DATE_RE   = /^\d{2}\/\d{2}\/\d{4}$/;  // DD/MM/YYYY

async function run(): Promise<void> {
  console.log("\n══ Fields Log — BN260225002 ══\n");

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

  // ── 3. Observations ──────────────────────────────────────────────────────────
  console.log("\n── Observations ────────────────────────────────────");

  console.log(`  ${TEST_CODE} found in patient list: ${!!row}`);

  if (row) {
    console.log(`  createdDateRaw: "${row.createdDateRaw}" (non-empty: ${row.createdDateRaw.length > 0}, DD/MM/YYYY: ${DATE_RE.test(row.createdDateRaw)})`);
    console.log(`  lastExamDateRaw: "${row.lastExamDateRaw}" (non-empty: ${row.lastExamDateRaw.length > 0}, DD/MM/YYYY: ${DATE_RE.test(row.lastExamDateRaw)})`);

    const createdYear = Number.parseInt(row.createdDateRaw.slice(6, 10), 10);
    const examYear    = Number.parseInt(row.lastExamDateRaw.slice(6, 10), 10);
    console.log(`  createdDateRaw year: ${createdYear} (>= 2020: ${createdYear >= 2020})`);
    console.log(`  lastExamDateRaw year: ${examYear} (>= 2020: ${examYear >= 2020})`);
  }

  await closeBrowser();
  console.log("\nDone.");
}

run().catch(async (err) => {
  console.error("[explore-fields] fatal:", err);
  await closeBrowser().catch(() => undefined);
  process.exit(1);
});
