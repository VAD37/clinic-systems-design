/**
 * run-patient-query-test.ts — Integration test for query-patients helpers.
 * Uses seed DB (clinic_test). Run: npm run test:patient:query
 */

import { truncateSeedData, insertSeedData } from "../../../db/seed/runner";
import { closePool } from "../../../db/client";
import {
  getClientFullRecord,
} from "../query-patients";
import {
  CLIENT_ID_P01, CLIENT_ID_P03, CLIENT_ID_P05,
  EXPECTED_P01, EXPECTED_P03, EXPECTED_P05,
} from "./patient-query.expected";

let passed = 0;
let failed = 0;

function assert(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    got:      ${JSON.stringify(actual)}`);
    failed++;
  }
}

function assertPartial(label: string, actual: Record<string, unknown>, expected: Record<string, unknown>) {
  for (const [key, val] of Object.entries(expected)) {
    assert(`${label}.${key}`, actual[key], val);
  }
}

async function main() {
  console.log("\n── Seeding test DB ──────────────────────────────────");
  await truncateSeedData();
  await insertSeedData();
  console.log("Seed complete.\n");

  // ── P01 ───────────────────────────────────────────────────────────────────────
  console.log("── P01: getClientFullRecord ─────────────────────────");
  const r01 = await getClientFullRecord(CLIENT_ID_P01);

  assertPartial("client", r01.client as Record<string, unknown>, EXPECTED_P01.client as Record<string, unknown>);
  if (EXPECTED_P01.latestPrescriptionCode !== null) {
    assert("latestPrescriptionCode", r01.latestPrescription?.prescription_code, EXPECTED_P01.latestPrescriptionCode);
    assert("medicineCount", r01.medicines.length, EXPECTED_P01.medicineCount);
    assert("examCount", r01.examHistory.length, EXPECTED_P01.examCount);
  } else {
    console.log("  (skipping prescription assertions — no seed prescriptions configured)");
  }

  console.log("\nFull record P01 (for reference):");
  console.log("  client:", JSON.stringify(r01.client, null, 2));
  console.log("  latestPrescription:", JSON.stringify(r01.latestPrescription, null, 2));
  console.log("  medicines count:", r01.medicines.length);
  console.log("  examHistory count:", r01.examHistory.length);

  // ── P03 ───────────────────────────────────────────────────────────────────────
  console.log("\n── P03: no phone patient ────────────────────────────");
  const r03 = await getClientFullRecord(CLIENT_ID_P03);
  assertPartial("client", r03.client as Record<string, unknown>, EXPECTED_P03.client as Record<string, unknown>);
  if (EXPECTED_P03.latestPrescriptionCode !== null) {
    assert("latestPrescriptionCode", r03.latestPrescription?.prescription_code, EXPECTED_P03.latestPrescriptionCode);
  }

  // ── P05 ───────────────────────────────────────────────────────────────────────
  console.log("\n── P05: no prescriptions ────────────────────────────");
  const r05 = await getClientFullRecord(CLIENT_ID_P05);
  assertPartial("client", r05.client as Record<string, unknown>, EXPECTED_P05.client as Record<string, unknown>);
  assert("latestPrescription is null", r05.latestPrescription, null);
  assert("examHistory is empty", r05.examHistory.length, EXPECTED_P05.examCount);

  console.log(`\n── Results: ${passed} passed, ${failed} failed ─────────────────`);
  await closePool();
  if (failed > 0) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
