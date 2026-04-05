import { describe, test, expect } from "vitest";
import {
  detectPatientFreshnessMismatch,
  normalizeDiagnosisRaw,
  normalizeExamDateRaw,
  type PatientFreshnessListRow,
} from "../../../src/services/crawler/patient-freshness";
import type { PatientFreshnessSnapshot } from "../../../src/shared/schema";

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

describe("normalizeExamDateRaw", () => {
  test("keeps dd/mm/yyyy", () => expect(normalizeExamDateRaw("30/03/2026")).toBe("30/03/2026"));
  test("drops time portion", () => expect(normalizeExamDateRaw("30/03/2026 08:15")).toBe("30/03/2026"));
  test("empty to null", () => expect(normalizeExamDateRaw("")).toBeNull());
});

describe("normalizeDiagnosisRaw", () => {
  test("trims and lowercases", () => expect(normalizeDiagnosisRaw("  Đau cột sống  ")).toBe("đau cột sống"));
  test("empty to null", () => expect(normalizeDiagnosisRaw("")).toBeNull());
});

describe("detectPatientFreshnessMismatch", () => {
  test("matching row does not refresh", () => {
    expect(detectPatientFreshnessMismatch(baseRow, baseSnapshot)).toEqual({ needsRefresh: false, reasons: [] });
  });

  test("missing local patient refreshes", () => {
    expect(detectPatientFreshnessMismatch(baseRow, null)).toEqual({ needsRefresh: true, reasons: ["missing-local-patient"] });
  });

  test("exam date mismatch refreshes", () => {
    expect(detectPatientFreshnessMismatch(baseRow, { ...baseSnapshot, lastExamDateRaw: "29/03/2026" }))
      .toEqual({ needsRefresh: true, reasons: ["last-exam-date"] });
  });

  test("diagnosis mismatch refreshes when remote diagnosis exists", () => {
    expect(detectPatientFreshnessMismatch(baseRow, { ...baseSnapshot, lastDiagnosisRaw: "Thoái hóa đốt sống" }))
      .toEqual({ needsRefresh: true, reasons: ["last-diagnosis"] });
  });

  test("missing remote diagnosis does not force refresh by itself", () => {
    expect(detectPatientFreshnessMismatch({ ...baseRow, lastDiagnosisRaw: "" }, baseSnapshot))
      .toEqual({ needsRefresh: false, reasons: [] });
  });

  test("missing local diagnosis refreshes when remote has exam signal", () => {
    expect(detectPatientFreshnessMismatch(baseRow, { ...baseSnapshot, lastDiagnosisRaw: "" }))
      .toEqual({ needsRefresh: true, reasons: ["missing-last-diagnosis"] });
  });

  test("missing local diagnosis with no remote exam signal does not refresh", () => {
    expect(detectPatientFreshnessMismatch(
      { ...baseRow, lastExamDateRaw: "", lastDiagnosisRaw: "" },
      { ...baseSnapshot, lastExamDateRaw: "", lastDiagnosisRaw: "" },
    )).toEqual({ needsRefresh: false, reasons: [] });
  });

  test("exam and diagnosis mismatch accumulate reasons", () => {
    expect(detectPatientFreshnessMismatch(
      { ...baseRow, lastExamDateRaw: "31/03/2026", lastDiagnosisRaw: "Thoát vị đĩa đệm" },
      baseSnapshot,
    )).toEqual({ needsRefresh: true, reasons: ["last-exam-date", "last-diagnosis"] });
  });
});
