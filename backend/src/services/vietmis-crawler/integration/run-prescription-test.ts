/**
 * run-prescription-test.ts — Integration test for prescription-detail scraper + DB write.
 *
 * Phase 1 — Scrape assertions:
 *   Scrapes each prescription in prescription-detail.expected.ts and validates
 *   header fields + medicine rows. Logs PASS/FAIL per field.
 *
 * Phase 2 — DB write test (DT260225004 only):
 *   Finds DT260225004 in the live prescription list (extracts patient_code from HTML).
 *   Scrapes the detail page.
 *   Upserts to vietmis_prescriptions + vietmis_prescription_medicines.
 *   Asserts the row was saved correctly.
 *   Cleans up after test (deletes the row).
 *
 * CLI:
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-prescription-test.ts
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-prescription-test.ts --id=DT260225004
 */

import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage } from "../auth";
import { scrapePrescDetail, scrapePrescDetailTyped } from "../prescription-detail";
import { extractPrescriptionListRows } from "../prescriptions";
import { upsertVietmisPrescription, upsertPrescriptionMedicines } from "../../db-sync/upsert-prescriptions";
import { query, getPool, closePool } from "../../../db/client";
import { EXPECTED } from "./prescription-detail.expected";

const DB_TEST_CODE = "DT260225004";

// ── Assertion helpers ───────────────────────────────────────────────────────────

let globalFailed = 0;

function check(
  label: string,
  actual: string | number,
  expected: string | number | undefined,
): boolean {
  if (expected === undefined) return true;
  const pass = String(actual).trim() === String(expected).trim();
  const icon = pass ? "✓" : "✗";
  const detail = pass ? "" : `  expected: "${expected}"  got: "${actual}"`;
  console.log(`  ${icon} ${label}${detail}`);
  if (!pass) globalFailed++;
  return pass;
}

function dbCheck(label: string, pass: boolean, detail = ""): boolean {
  const icon = pass ? "✓" : "✗";
  console.log(`  ${icon} ${label}${detail ? " | " + detail : ""}`);
  if (!pass) globalFailed++;
  return pass;
}

// ── Phase 1: Scrape assertions ──────────────────────────────────────────────────

async function runScrapeTests(page: import("playwright").Page, filterIds?: string[]): Promise<void> {
  const ids = filterIds?.length ? filterIds : Object.keys(EXPECTED);

  if (ids.length === 0) {
    console.error("No prescription IDs to test. Add entries to prescription-detail.expected.ts");
    process.exit(1);
  }

  let passed = 0;
  let failed = 0;

  for (const id of ids) {
    const exp = EXPECTED[id];
    if (!exp) {
      console.warn(`\n[SKIP] ${id} — no expected data in prescription-detail.expected.ts`);
      continue;
    }

    console.log(`\n[SCRAPE] ${id}`);

    let detail;
    try {
      detail = await scrapePrescDetail(page, id);
    } catch (err) {
      console.error(`  ✗ scrape failed: ${err instanceof Error ? err.message : String(err)}`);
      failed++;
      globalFailed++;
      continue;
    }

    console.log(`  Header: ${Object.entries(detail.header).map(([k, v]) => `${k}=${v}`).join(", ")}`);
    console.log(`  Medicines (${detail.medicineRows.length}): ${detail.medicineRows.map((r) => r.slice(0, 3).join("|")).join("; ")}`);

    const h = detail.header;
    const get = (...keys: string[]) => {
      for (const k of keys) {
        const found = Object.keys(h).find((hk) => hk.toLowerCase().includes(k.toLowerCase()));
        if (found) return h[found];
      }
      return "";
    };

    const results: boolean[] = [];
    results.push(check("patientName",  get("họ tên", "bệnh nhân", "tên"),              exp.patientName));
    results.push(check("phone",        get("điện thoại", "phone", "sđt") || h["Phone"], exp.phone));
    results.push(check("diagnosis",    get("chẩn đoán", "chan doan"),                   exp.diagnosis));
    results.push(check("revisitDate",  get("tái khám", "ngày tái"),                     exp.revisitDate));
    results.push(check("doctor",       get("bác sĩ", "người lập"),                      exp.doctor));
    results.push(check("medicineCount", detail.medicineRows.length,                     exp.medicineCount));

    const med0 = detail.medicineRows[0];
    results.push(check("firstMedicineName",  med0?.[1] ?? "", exp.firstMedicineName));
    results.push(check("firstMedicineQty",   med0?.[2] ?? "", exp.firstMedicineQty));
    results.push(check("firstMedicineUnit",  med0?.[3] ?? "", exp.firstMedicineUnit));
    results.push(check("firstMedicineUsage", med0?.[4] ?? "", exp.firstMedicineUsage));

    const allPass = results.every(Boolean);
    if (allPass) { passed++; console.log("  → PASS"); }
    else         { failed++; console.log("  → FAIL"); }
  }

  console.log(`\n${"─".repeat(40)}`);
  console.log(`Scrape: ${passed} passed, ${failed} failed / ${ids.length} total`);
}

// ── Phase 2: DB write test (DT260225004) ───────────────────────────────────────

async function runDbTest(page: import("playwright").Page): Promise<void> {
  console.log(`\n${"═".repeat(50)}`);
  console.log(`DB Write Test — ${DB_TEST_CODE}`);
  console.log("═".repeat(50));

  // ── 2a. Find DT260225004 list row from prescription list ───────────────────
  console.log("\n── Step 1: Find list row (patient_code from HTML) ──");
  const listRows = await extractPrescriptionListRows(page);
  const listRow = listRows.find((r) => r.prescriptionCode === DB_TEST_CODE);
  dbCheck(
    `${DB_TEST_CODE} found in prescription list`,
    !!listRow,
    listRow ? `patient_code=${listRow.patient.patientCode}` : "not found",
  );

  if (!listRow) {
    console.log("  [SKIP] Cannot proceed without list row — is DT260225004 on this account?");
    return;
  }

  dbCheck("patient_code is BN260225002", listRow.patient.patientCode === "BN260225002",
    `got: "${listRow.patient.patientCode}"`);

  // ── 2b. Scrape detail ──────────────────────────────────────────────────────
  console.log("\n── Step 2: Scrape detail page ──────────────────────");
  const detail = await scrapePrescDetailTyped(page, DB_TEST_CODE);
  dbCheck("medicineCount = 1", detail.medicines.length === 1, `got: ${detail.medicines.length}`);
  dbCheck("diagnosis non-empty", detail.diagnosis.length > 0, `got: "${detail.diagnosis}"`);

  // ── 2c. Clean up any previous test row ────────────────────────────────────
  console.log("\n── Step 3: Pre-test cleanup ────────────────────────");
  await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code = $1", [DB_TEST_CODE]);
  await query("DELETE FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
  const preClean = await query("SELECT 1 FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
  dbCheck("Pre-test: no existing row", preClean.rows.length === 0);

  // ── 2d. Upsert ────────────────────────────────────────────────────────────
  console.log("\n── Step 4: Write to DB ─────────────────────────────");
  await upsertVietmisPrescription(listRow, detail);
  await upsertPrescriptionMedicines(DB_TEST_CODE, detail.medicines);

  // ── 2e. Verify prescription row ───────────────────────────────────────────
  console.log("\n── Step 5: Verify prescription row ─────────────────");
  const presRow = await query(
    "SELECT prescription_code, patient_code, diagnosis, created_date_raw FROM vietmis_prescriptions WHERE prescription_code = $1",
    [DB_TEST_CODE],
  );
  dbCheck("Prescription row inserted", presRow.rows.length === 1);
  if (presRow.rows.length > 0) {
    const r = presRow.rows[0] as Record<string, string>;
    dbCheck("patient_code saved", r.patient_code === "BN260225002", `got: "${r.patient_code}"`);
    dbCheck("diagnosis saved",    (r.diagnosis ?? "").length > 0,   `got: "${r.diagnosis}"`);
    dbCheck("created_date_raw saved", (r.created_date_raw ?? "").length > 0, `got: "${r.created_date_raw}"`);
  }

  // ── 2f. Verify medicine rows ──────────────────────────────────────────────
  console.log("\n── Step 6: Verify medicine rows ────────────────────");
  const medRows = await query(
    "SELECT sort_order, name, quantity, unit FROM vietmis_prescription_medicines WHERE prescription_code = $1 ORDER BY sort_order",
    [DB_TEST_CODE],
  );
  dbCheck("1 medicine row saved", medRows.rows.length === 1, `got: ${medRows.rows.length}`);
  if (medRows.rows.length > 0) {
    const m = medRows.rows[0] as Record<string, unknown>;
    dbCheck("medicine name non-empty", String(m.name ?? "").length > 0, `got: "${m.name}"`);
    dbCheck("sort_order = 0", m.sort_order === 0, `got: ${m.sort_order}`);
  }

  // ── 2g. Cleanup ───────────────────────────────────────────────────────────
  console.log("\n── Step 7: Cleanup ─────────────────────────────────");
  await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code = $1", [DB_TEST_CODE]);
  await query("DELETE FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
  const postClean = await query("SELECT 1 FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
  dbCheck("Cleanup: row deleted", postClean.rows.length === 0);
}

// ── Phase 3: Medicine replacement test ─────────────────────────────────────────
//
// Tests that re-syncing replaces the entire medicine list — old rows are deleted,
// new rows are inserted. Covers: expand (more), shrink (fewer), collapse (zero).
// Does NOT require live site changes — uses crafted arrays + real scraped baseline.

async function runMedicineReplacementTest(page: import("playwright").Page): Promise<void> {
  console.log(`\n${"═".repeat(50)}`);
  console.log("Medicine Replacement Test — upsertPrescriptionMedicines");
  console.log("═".repeat(50));

  // ── Setup: write real baseline row ────────────────────────────────────────
  console.log("\n── Setup: write baseline (real data) ──────────────");
  const listRows = await extractPrescriptionListRows(page);
  const listRow = listRows.find((r) => r.prescriptionCode === DB_TEST_CODE);
  if (!listRow) {
    console.log("  [SKIP] DT260225004 not found in list — cannot run medicine replacement test");
    return;
  }
  const detail = await scrapePrescDetailTyped(page, DB_TEST_CODE);
  await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code = $1", [DB_TEST_CODE]);
  await query("DELETE FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
  await upsertVietmisPrescription(listRow, detail);
  await upsertPrescriptionMedicines(DB_TEST_CODE, detail.medicines);

  const baselineCount = await query(
    "SELECT COUNT(*) AS n FROM vietmis_prescription_medicines WHERE prescription_code = $1",
    [DB_TEST_CODE],
  );
  const baseline = Number((baselineCount.rows[0] as { n: string }).n);
  dbCheck(`Baseline written (${baseline} medicine(s))`, baseline === detail.medicines.length,
    `scraped=${detail.medicines.length}, db=${baseline}`);

  // ── Case 1: Expand — replace with 3 fake medicines ────────────────────────
  console.log("\n── Case 1: Expand (3 fake medicines) ───────────────");
  const fakeMedicines3 = [
    { medicineIdRaw: "T001", medicineId: 1, name: "Thuốc A", quantity: 10, unit: "viên", usage: "2 viên/ngày" },
    { medicineIdRaw: "T002", medicineId: 2, name: "Thuốc B", quantity: 5,  unit: "gói",  usage: "1 gói sáng" },
    { medicineIdRaw: "T003", medicineId: 3, name: "Thuốc C", quantity: 1,  unit: "lọ",   usage: "uống tối" },
  ];
  await upsertPrescriptionMedicines(DB_TEST_CODE, fakeMedicines3);
  const expand = await query(
    "SELECT sort_order, name FROM vietmis_prescription_medicines WHERE prescription_code = $1 ORDER BY sort_order",
    [DB_TEST_CODE],
  );
  dbCheck("Expand: DB has exactly 3 rows", expand.rows.length === 3, `got: ${expand.rows.length}`);
  dbCheck("Expand: sort_order 0,1,2 present",
    (expand.rows as { sort_order: number }[]).map((r) => r.sort_order).join(",") === "0,1,2");
  dbCheck("Expand: no leftover baseline rows", expand.rows.length !== baseline || baseline === 3,
    `was ${baseline}, now ${expand.rows.length}`);

  // ── Case 2: Shrink — replace with 1 fake medicine ─────────────────────────
  console.log("\n── Case 2: Shrink (1 fake medicine) ────────────────");
  const fakeMedicines1 = [
    { medicineIdRaw: "T099", medicineId: 99, name: "Thuốc duy nhất", quantity: 7, unit: "viên", usage: "3 lần/ngày" },
  ];
  await upsertPrescriptionMedicines(DB_TEST_CODE, fakeMedicines1);
  const shrink = await query(
    "SELECT sort_order, name FROM vietmis_prescription_medicines WHERE prescription_code = $1 ORDER BY sort_order",
    [DB_TEST_CODE],
  );
  dbCheck("Shrink: DB has exactly 1 row", shrink.rows.length === 1, `got: ${shrink.rows.length}`);
  dbCheck("Shrink: no stale rows from expand",
    !(shrink.rows as { sort_order: number }[]).some((r) => r.sort_order > 0));

  // ── Case 3: Collapse — replace with empty list ────────────────────────────
  console.log("\n── Case 3: Collapse (empty list) ───────────────────");
  await upsertPrescriptionMedicines(DB_TEST_CODE, []);
  const collapse = await query(
    "SELECT 1 FROM vietmis_prescription_medicines WHERE prescription_code = $1",
    [DB_TEST_CODE],
  );
  dbCheck("Collapse: DB has 0 medicine rows", collapse.rows.length === 0, `got: ${collapse.rows.length}`);

  // ── Case 4: Restore — put original scraped list back ──────────────────────
  console.log("\n── Case 4: Restore (original scraped list) ─────────");
  await upsertPrescriptionMedicines(DB_TEST_CODE, detail.medicines);
  const restore = await query(
    "SELECT sort_order, name FROM vietmis_prescription_medicines WHERE prescription_code = $1 ORDER BY sort_order",
    [DB_TEST_CODE],
  );
  dbCheck(`Restore: DB has ${detail.medicines.length} row(s)`, restore.rows.length === detail.medicines.length,
    `got: ${restore.rows.length}`);

  // ── Cleanup ────────────────────────────────────────────────────────────────
  console.log("\n── Cleanup ─────────────────────────────────────────");
  await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code = $1", [DB_TEST_CODE]);
  await query("DELETE FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
  const clean = await query("SELECT 1 FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
  dbCheck("Cleanup: row deleted", clean.rows.length === 0);
}

// ── Entry point ─────────────────────────────────────────────────────────────────

const argIds = process.argv
  .find((a) => a.startsWith("--id="))
  ?.split("=")[1]
  ?.split(",")
  .map((s) => s.trim())
  .filter(Boolean);

async function main(): Promise<void> {
  // DB pool must be open before Phase 2
  getPool();

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  // Phase 1: scrape assertions
  await runScrapeTests(page, argIds ?? []);

  // Phase 2: DB write test — always run for DT260225004 unless a specific other ID was requested
  const skipDbTest = argIds && argIds.length > 0 && !argIds.includes(DB_TEST_CODE);
  if (!skipDbTest) {
    await runDbTest(page);
    await runMedicineReplacementTest(page);
  }

  console.log(`\n${"═".repeat(50)}`);
  console.log(globalFailed === 0 ? "ALL PASS" : `${globalFailed} FAILED`);
  console.log("═".repeat(50));

  await closeBrowser();
  await closePool();
  if (globalFailed > 0) process.exit(1);
}

main().catch(async (err) => {
  console.error("Test runner error:", err);
  await closeBrowser().catch(() => undefined);
  await closePool().catch(() => undefined);
  process.exit(1);
});
