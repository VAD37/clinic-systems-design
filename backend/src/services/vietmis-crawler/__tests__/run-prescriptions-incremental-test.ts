/**
 * run-prescriptions-incremental-test.ts — Unit tests for incremental DT filtering.
 *
 * Zero dependencies: no DB, no browser, no env file.
 * Run: npm run test:prescriptions:incremental
 */

import type { CrawlerPrescriptionListRow } from "../../../shared/schema";
import { selectNewPrescriptionRows } from "../prescriptions";

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  PASS ✓  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL ✗  ${label}`);
    console.log(`          expected: ${JSON.stringify(expected)}`);
    console.log(`          actual:   ${JSON.stringify(actual)}`);
    failed++;
  }
}

function row(code: string, patientCode = "BN260225002"): CrawlerPrescriptionListRow {
  return {
    rowId: code,
    prescriptionCode: code,
    patient: {
      name: "TEST PATIENT",
      patientCode,
      genderRaw: "Nam",
      ageRaw: "35",
    },
    diagnosis: "Test diagnosis",
    revisitDateRaw: "",
    doctorName: "BS. Test",
    createdDateRaw: "30/03/2026 09:00",
    createdAtUnix: null,
  };
}

console.log("\nselectNewPrescriptionRows");

check(
  "empty maxCode returns all rows",
  selectNewPrescriptionRows([
    row("DT260330003"),
    row("DT990000001"),
  ], "").map((item) => item.prescriptionCode),
  ["DT260330003", "DT990000001"],
);

check(
  "filters out rows at or below local max code",
  selectNewPrescriptionRows([
    row("DT260330005"),
    row("DT260330004"),
    row("DT260330003"),
    row("DT990000001"),
  ], "DT260330003").map((item) => item.prescriptionCode),
  ["DT260330005", "DT260330004"],
);

check(
  "returns empty array when page is fully old",
  selectNewPrescriptionRows([
    row("DT260330003"),
    row("DT990000001"),
  ], "DT260330003").map((item) => item.prescriptionCode),
  [],
);

check(
  "preserves rows for multiple new prescriptions tied to one patient",
  selectNewPrescriptionRows([
    row("DT260330006", "BN260330001"),
    row("DT260330005", "BN260330001"),
    row("DT260330004", "BN260330002"),
  ], "DT260330004").map((item) => item.prescriptionCode),
  ["DT260330006", "DT260330005"],
);

if (failed > 0) {
  console.error(`\nFAIL: ${failed} incremental prescription test(s) failed`);
  process.exit(1);
}

console.log(`\nPASS: ${passed} incremental prescription test(s) passed`);