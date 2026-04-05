import { describe, test, expect } from "vitest";
import type { PatientFreshnessSnapshot } from "../../../src/shared/schema";
import type { PatientFreshnessListRow } from "../../../src/services/crawler/patient-freshness";
import { scanPatientMismatches } from "../../../src/services/scheduler/patient-mismatch-refresh";

function row(code: string, overrides: Partial<PatientFreshnessListRow> = {}): PatientFreshnessListRow {
  return {
    code,
    createdDateRaw: "30/03/2026",
    lastExamDateRaw: "30/03/2026",
    lastDiagnosisRaw: "Đau cột sống thắt lưng",
    ...overrides,
  };
}

describe("scanPatientMismatches", () => {
  const rows: PatientFreshnessListRow[] = [
    row("BN260330001"),
    row("BN260330002", { lastExamDateRaw: "31/03/2026" }),
    row("BN260330003", { lastDiagnosisRaw: "Thoát vị đĩa đệm" }),
    row("BN260330004"),
  ];

  const snapshots = new Map<string, PatientFreshnessSnapshot | null>([
    ["BN260330001", { patientCode: "BN260330001", lastExamDateRaw: "30/03/2026", lastDiagnosisRaw: "Đau cột sống thắt lưng" }],
    ["BN260330002", { patientCode: "BN260330002", lastExamDateRaw: "30/03/2026", lastDiagnosisRaw: "Đau cột sống thắt lưng" }],
    ["BN260330003", { patientCode: "BN260330003", lastExamDateRaw: "30/03/2026", lastDiagnosisRaw: "Đau cơ vai gáy" }],
    ["BN260330004", null],
  ]);

  test("reads snapshots in list order and returns correct mismatches", async () => {
    const readOrder: string[] = [];
    const selected: Array<{ code: string; reasons: string[] }> = [];

    const mismatchedPatients = await scanPatientMismatches(
      rows,
      async (patientCode) => { readOrder.push(patientCode); return snapshots.get(patientCode) ?? null; },
      ({ row: mismatchRow, mismatch }) => { selected.push({ code: mismatchRow.code, reasons: mismatch.reasons }); },
    );

    expect(readOrder).toEqual(["BN260330001", "BN260330002", "BN260330003", "BN260330004"]);
    expect(mismatchedPatients).toBe(3);
    expect(selected).toEqual([
      { code: "BN260330002", reasons: ["last-exam-date"] },
      { code: "BN260330003", reasons: ["last-diagnosis"] },
      { code: "BN260330004", reasons: ["missing-local-patient"] },
    ]);
  });
});
