/**
 * run-patient-freshness-test.ts — Unit tests for patient freshness comparison.
 *
 * Zero dependencies: no DB, no env file, no browser.
 * Run: npm run test:patient:freshness
 */

import {
  detectPatientFreshnessMismatch,
  normalizeDiagnosisRaw,
  normalizeExamDateRaw,
  type PatientFreshnessListRow,
} from "../patient-freshness";
import type { PatientFreshnessSnapshot } from "../../../shared/schema";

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

const baseRow: PatientFreshnessListRow = {
  code: "BN260330001",
  createdDateRaw: "30/03/2026",
  lastExamDateRaw: "30/03/2026",
  lastDiagnosisRaw: "Đau cột sống thắt lưng",
};

const baseSnapshot: PatientFreshnessSnapshot = {
  patientCode: "BN260330001",
  lastExamDateRaw: "30/03/2026",
  lastDiagnosisRaw: "Đau cột sống thắt lưng",
};

console.log("\nnormalizeExamDateRaw");
check("keeps dd/mm/yyyy", normalizeExamDateRaw("30/03/2026"), "30/03/2026");
check("drops time portion", normalizeExamDateRaw("30/03/2026 08:15"), "30/03/2026");
check("empty to null", normalizeExamDateRaw(""), null);

console.log("\nnormalizeDiagnosisRaw");
check("trims and lowercases", normalizeDiagnosisRaw("  Đau cột sống  "), "đau cột sống");
check("empty to null", normalizeDiagnosisRaw(""), null);

console.log("\ndetectPatientFreshnessMismatch");
check(
  "matching row does not refresh",
  detectPatientFreshnessMismatch(baseRow, baseSnapshot),
  { needsRefresh: false, reasons: [] },
);

check(
  "missing local patient refreshes",
  detectPatientFreshnessMismatch(baseRow, null),
  { needsRefresh: true, reasons: ["missing-local-patient"] },
);

check(
  "exam date mismatch refreshes",
  detectPatientFreshnessMismatch(baseRow, {
    ...baseSnapshot,
    lastExamDateRaw: "29/03/2026",
  }),
  { needsRefresh: true, reasons: ["last-exam-date"] },
);

check(
  "diagnosis mismatch refreshes when remote diagnosis exists",
  detectPatientFreshnessMismatch(baseRow, {
    ...baseSnapshot,
    lastDiagnosisRaw: "Thoái hóa đốt sống",
  }),
  { needsRefresh: true, reasons: ["last-diagnosis"] },
);

check(
  "missing remote diagnosis does not force refresh by itself",
  detectPatientFreshnessMismatch({
    ...baseRow,
    lastDiagnosisRaw: "",
  }, baseSnapshot),
  { needsRefresh: false, reasons: [] },
);

check(
  "missing local diagnosis refreshes when remote has exam signal",
  detectPatientFreshnessMismatch(baseRow, {
    ...baseSnapshot,
    lastDiagnosisRaw: "",
  }),
  { needsRefresh: true, reasons: ["missing-last-diagnosis"] },
);

check(
  "missing local diagnosis with no remote exam signal does not refresh",
  detectPatientFreshnessMismatch(
    {
      ...baseRow,
      lastExamDateRaw: "",
      lastDiagnosisRaw: "",
    },
    {
      ...baseSnapshot,
      lastExamDateRaw: "",
      lastDiagnosisRaw: "",
    },
  ),
  { needsRefresh: false, reasons: [] },
);

check(
  "exam and diagnosis mismatch accumulate reasons",
  detectPatientFreshnessMismatch({
    ...baseRow,
    lastExamDateRaw: "31/03/2026",
    lastDiagnosisRaw: "Thoát vị đĩa đệm",
  }, baseSnapshot),
  { needsRefresh: true, reasons: ["last-exam-date", "last-diagnosis"] },
);

if (failed > 0) {
  console.error(`\nFAIL: ${failed} patient freshness test(s) failed`);
  process.exit(1);
}

console.log(`\nPASS: ${passed} patient freshness test(s) passed`);