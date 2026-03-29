/**
 * run-prescription-40-test.ts — Migration test: scrape 40 prescriptions → write to DB.
 *
 * What this test validates:
 *   - Collects up to 40 DT codes from the prescription list (with early stop)
 *   - Skips rows with 0 or 2+ BN codes in the patient cell (right-to-left safety)
 *   - For each prescription: scrape detail page, validate structure, write to DB
 *   - After all batches: asserts expected row counts in vietmis_prescriptions
 *     and vietmis_prescription_medicines
 *   - Does NOT clean up rows (keeps data for inspection in NocoDB)
 *   - Exits with code 1 if any prescription fails or DB counts are wrong
 *
 * CLI:
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-prescription-40-test.ts
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-prescription-40-test.ts --limit=10
 */

import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage } from "../auth";
import { scrapePrescDetailTyped } from "../prescription-detail";
import { extractPrescriptionListRows } from "../prescriptions";
import { upsertVietmisPrescription, upsertPrescriptionMedicines } from "../../db-sync/upsert-prescriptions";
import { query, getPool, closePool } from "../../../db/client";

// ── Args ──────────────────────────────────────────────────────────────────────

const argv = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? "true"];
  }),
);
const LIMIT = argv.limit ? Number.parseInt(argv.limit, 10) : 40;

// ── Helpers ───────────────────────────────────────────────────────────────────

let failCount = 0;

function check(label: string, pass: boolean, detail = ""): boolean {
  const icon = pass ? "PASS" : "FAIL";
  console.log(`  [${icon}] ${label}${detail ? " | " + detail : ""}`);
  if (!pass) failCount++;
  return pass;
}

// ── Main ──────────────────────────────────────────────────────────────────────

type Result = { code: string; passed: boolean; medicineCount: number; note: string };

async function run(): Promise<void> {
  console.log(`\n══ Prescription Migration Test (limit=${LIMIT}) ══\n`);

  getPool();

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  // ── 1. Collect list rows with early stop ────────────────────────────────────

  console.log("── Collecting prescription list rows ───────────────");
  const allRows = await extractPrescriptionListRows(page);
  const listRows = allRows.slice(0, LIMIT);
  console.log(`  → ${listRows.length} valid rows collected (patient codes resolved)\n`);

  check("Got expected number of list rows", listRows.length === LIMIT, `got ${listRows.length}, want ${LIMIT}`);
  check("All rows have patient_code", listRows.every((r) => r.patient.patientCode.length > 0));

  // ── 2. Scrape details + write to DB ─────────────────────────────────────────

  console.log("\n── Scraping details + writing to DB ────────────────");
  const results: Result[] = [];

  for (let i = 0; i < listRows.length; i++) {
    const row = listRows[i];
    const prefix = `[${String(i + 1).padStart(2, "0")}/${listRows.length}] ${row.prescriptionCode}`;

    try {
      const detail = await scrapePrescDetailTyped(page, row.prescriptionCode);

      // Structural assertions
      const structOk =
        Array.isArray(detail.medicines) &&
        (detail.medicines.length === 0 || detail.medicines[0].name.trim().length > 0);

      if (!structOk) {
        console.log(`  ✗ ${prefix} — structural check failed`);
        results.push({ code: row.prescriptionCode, passed: false, medicineCount: detail.medicines.length, note: "structural check failed" });
        failCount++;
        continue;
      }

      // Write to DB
      await upsertVietmisPrescription(row, detail);
      await upsertPrescriptionMedicines(row.prescriptionCode, detail.medicines);

      const note = `patient=${row.patient.patientCode} medicines=${detail.medicines.length}`;
      console.log(`  ✓ ${prefix} — ${note}`);
      results.push({ code: row.prescriptionCode, passed: true, medicineCount: detail.medicines.length, note });
    } catch (err) {
      const note = err instanceof Error ? err.message : String(err);
      console.log(`  ✗ ${prefix} — ${note}`);
      results.push({ code: row.prescriptionCode, passed: false, medicineCount: 0, note });
      failCount++;
    }
  }

  // ── 3. DB count assertions ──────────────────────────────────────────────────

  console.log("\n── DB assertions ───────────────────────────────────");
  const codes = listRows.map((r) => r.prescriptionCode);
  const placeholders = codes.map((_, i) => `$${i + 1}`).join(",");

  const presCount = await query(
    `SELECT COUNT(*)::int AS n FROM vietmis_prescriptions WHERE prescription_code IN (${placeholders})`,
    codes,
  );
  const presN = (presCount.rows[0] as { n: number }).n;
  check(
    `${LIMIT} prescriptions in DB`,
    presN === listRows.filter((r) => results.find((res) => res.code === r.prescriptionCode && res.passed)).length,
    `DB has ${presN}`,
  );

  const medCount = await query(
    `SELECT COUNT(*)::int AS n FROM vietmis_prescription_medicines WHERE prescription_code IN (${placeholders})`,
    codes,
  );
  const medN = (medCount.rows[0] as { n: number }).n;
  const expectedMeds = results.filter((r) => r.passed).reduce((sum, r) => sum + r.medicineCount, 0);
  check(
    `Medicine rows match scraped count (${expectedMeds})`,
    medN === expectedMeds,
    `DB has ${medN}`,
  );

  // ── Summary ─────────────────────────────────────────────────────────────────

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;

  console.log(`\n${"─".repeat(50)}`);
  console.log(`Scrape+Write: ${passed} passed, ${failed} failed / ${results.length} total`);
  console.log(`DB: ${presN} prescriptions, ${medN} medicine rows`);
  if (failCount > 0) {
    console.log("\nFailed:");
    for (const r of results.filter((r) => !r.passed)) {
      console.log(`  ✗ ${r.code} — ${r.note}`);
    }
  }
  console.log("─".repeat(50));

  await closeBrowser();
  await closePool();
  if (failCount > 0) process.exit(1);
}

run().catch(async (err) => {
  console.error("[prescription-40-test] fatal:", err);
  await closeBrowser().catch(() => undefined);
  await closePool().catch(() => undefined);
  process.exit(1);
});
