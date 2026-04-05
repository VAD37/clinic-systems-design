import { describe, test, expect } from "vitest";
import type { CrawlerPrescriptionListRow } from "../../../src/shared/schema";
import { selectNewPrescriptionRows } from "../../../src/services/vietmis-crawler/prescriptions";

function row(code: string, patientCode = "BN260225002"): CrawlerPrescriptionListRow {
  return {
    rowId: code,
    prescriptionCode: code,
    patient: { name: "TEST PATIENT", patientCode, genderRaw: "Nam", ageRaw: "35" },
    diagnosis: "Test diagnosis",
    revisitDateRaw: "",
    doctorName: "BS. Test",
    createdDateRaw: "30/03/2026 09:00",
    createdAtUnix: null,
  };
}

describe("selectNewPrescriptionRows", () => {
  test("empty maxCode returns all rows", () => {
    const result = selectNewPrescriptionRows([row("DT260330003"), row("DT990000001")], "");
    expect(result.map((r) => r.prescriptionCode)).toEqual(["DT260330003", "DT990000001"]);
  });

  test("filters out rows at or below local max code", () => {
    const result = selectNewPrescriptionRows(
      [row("DT260330005"), row("DT260330004"), row("DT260330003"), row("DT990000001")],
      "DT260330003",
    );
    expect(result.map((r) => r.prescriptionCode)).toEqual(["DT260330005", "DT260330004"]);
  });

  test("returns empty array when page is fully old", () => {
    const result = selectNewPrescriptionRows([row("DT260330003"), row("DT990000001")], "DT260330003");
    expect(result.map((r) => r.prescriptionCode)).toEqual([]);
  });

  test("preserves rows for multiple new prescriptions tied to one patient", () => {
    const result = selectNewPrescriptionRows(
      [row("DT260330006", "BN260330001"), row("DT260330005", "BN260330001"), row("DT260330004", "BN260330002")],
      "DT260330004",
    );
    expect(result.map((r) => r.prescriptionCode)).toEqual(["DT260330006", "DT260330005"]);
  });
});
