/**
 * run-prescription-test.ts — Integration test for prescription-detail scraper.
 *
 * Scrapes each prescription in prescription-detail.expected.ts and validates
 * header fields + medicine rows. Logs PASS/FAIL per field.
 *
 * CLI:
 *   npx ts-node --transpile-only src/services/crawler/integration/run-prescription-test.ts
 *   npx ts-node --transpile-only src/services/crawler/integration/run-prescription-test.ts --id=DT260225004
 */

import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage } from "../auth";
import { scrapePrescDetail } from "../prescription-detail";
import { EXPECTED } from "./prescription-detail.expected";

// ── Assertion helpers ───────────────────────────────────────────────────────────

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
  return pass;
}

// ── Test runner ─────────────────────────────────────────────────────────────────

async function runTests(filterIds?: string[]): Promise<void> {
  const ids = filterIds?.length ? filterIds : Object.keys(EXPECTED);

  if (ids.length === 0) {
    console.error("No prescription IDs to test. Add entries to prescription-detail.expected.ts");
    process.exit(1);
  }

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  let passed = 0;
  let failed = 0;

  for (const id of ids) {
    const exp = EXPECTED[id];
    if (!exp) {
      console.warn(`\n[SKIP] ${id} — no expected data in prescription-detail.expected.ts`);
      continue;
    }

    console.log(`\n[TEST] ${id}`);

    let detail;
    try {
      detail = await scrapePrescDetail(page, id);
    } catch (err) {
      console.error(`  ✗ scrape failed: ${err instanceof Error ? err.message : String(err)}`);
      failed++;
      continue;
    }

    // Debug output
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

    // ── Field assertions ──────────────────────────────────────────────────────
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
  console.log(`Results: ${passed} passed, ${failed} failed / ${ids.length} total`);
  console.log("─".repeat(40));

  await closeBrowser();
  if (failed > 0) process.exit(1);
}

// ── Entry point ─────────────────────────────────────────────────────────────────

const argIds = process.argv
  .find((a) => a.startsWith("--id="))
  ?.split("=")[1]
  ?.split(",")
  .map((s) => s.trim())
  .filter(Boolean);

runTests(argIds ?? []).catch((err) => {
  console.error("Test runner error:", err);
  process.exit(1);
});
