/**
 * run-patient-mismatch-selection-test.ts — Unit tests for daily patient mismatch selection.
 *
 * Zero dependencies: no DB, no env file, no browser.
 * Run: npm run test:patient:mismatch
 */

import type { PatientFreshnessSnapshot } from "../../../shared/schema";
import type { PatientFreshnessListRow } from "../../crawler/patient-freshness";
import { scanPatientMismatches } from "../patient-mismatch-refresh";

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

function row(
  code: string,
  overrides: Partial<PatientFreshnessListRow> = {},
): PatientFreshnessListRow {
  return {
    code,
    createdDateRaw: "30/03/2026",
    lastExamDateRaw: "30/03/2026",
    lastDiagnosisRaw: "Đau cột sống thắt lưng",
    ...overrides,
  };
}

async function main(): Promise<void> {
  const rows: PatientFreshnessListRow[] = [
    row("BN260330001"),
    row("BN260330002", { lastExamDateRaw: "31/03/2026" }),
    row("BN260330003", { lastDiagnosisRaw: "Thoát vị đĩa đệm" }),
    row("BN260330004"),
  ];

  const snapshots = new Map<string, PatientFreshnessSnapshot | null>([
    ["BN260330001", {
      patientCode: "BN260330001",
      lastExamDateRaw: "30/03/2026",
      lastDiagnosisRaw: "Đau cột sống thắt lưng",
    }],
    ["BN260330002", {
      patientCode: "BN260330002",
      lastExamDateRaw: "30/03/2026",
      lastDiagnosisRaw: "Đau cột sống thắt lưng",
    }],
    ["BN260330003", {
      patientCode: "BN260330003",
      lastExamDateRaw: "30/03/2026",
      lastDiagnosisRaw: "Đau cơ vai gáy",
    }],
    ["BN260330004", null],
  ]);

  const readOrder: string[] = [];
  const selected: Array<{ code: string; reasons: string[] }> = [];

  const mismatchedPatients = await scanPatientMismatches(
    rows,
    async (patientCode) => {
      readOrder.push(patientCode);
      return snapshots.get(patientCode) ?? null;
    },
    ({ row: mismatchRow, mismatch }) => {
      selected.push({
        code: mismatchRow.code,
        reasons: mismatch.reasons,
      });
    },
  );

  console.log("\nscanPatientMismatches");
  check("reads snapshots one patient at a time in list order", readOrder, [
    "BN260330001",
    "BN260330002",
    "BN260330003",
    "BN260330004",
  ]);
  check("returns mismatch count", mismatchedPatients, 3);
  check("selects exam, diagnosis, and missing-patient mismatches", selected, [
    { code: "BN260330002", reasons: ["last-exam-date"] },
    { code: "BN260330003", reasons: ["last-diagnosis"] },
    { code: "BN260330004", reasons: ["missing-local-patient"] },
  ]);
}

main()
  .catch((err) => {
    console.error(err);
    failed++;
  })
  .finally(() => {
    if (failed > 0) {
      console.error(`\nFAIL: ${failed} patient mismatch selection test(s) failed`);
      process.exit(1);
    }

    console.log(`\nPASS: ${passed} patient mismatch selection test(s) passed`);
  });