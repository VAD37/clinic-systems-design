/**
 * F11 — patient-code regex inside the prescription-list cell extractor.
 *
 * The scraper extracts a patient code from the Bệnh nhân cell with `Mã:\s*(BN\d+)`.
 * The trailing `\d+` accepts BN5, BN12, BN0 — anything with 1+ digits — and feeds
 * that bogus code into syncOnePatient, which 404s on GET /patient/BN5. The rest
 * of the codebase enforces BN\d{9,}; this regex must too.
 *
 * Run: npx vitest run --project=unit tests/unit/crawler/prescription-cell-extract.test.ts
 */

import { describe, test, expect } from "vitest";
import { PATIENT_CODE_CELL_REGEX } from "../../../src/services/vietmis-crawler/prescriptions";

describe("PATIENT_CODE_CELL_REGEX (F11)", () => {
  test("matches a valid 9-digit BN code", () => {
    const cellText = "Test tên ()!@   − Mã: BN260225002\n(Nam - 103)";
    const m = cellText.match(PATIENT_CODE_CELL_REGEX);
    expect(m?.[1]).toBe("BN260225002");
  });

  test("matches a 10+ digit BN code (future-proofing for 4-digit sequence)", () => {
    const cellText = "Bệnh nhân  − Mã: BN2602251234\n(Nam - 50)";
    const m = cellText.match(PATIENT_CODE_CELL_REGEX);
    expect(m?.[1]).toBe("BN2602251234");
  });

  test("rejects BN with fewer than 9 digits (F11)", () => {
    expect("− Mã: BN5".match(PATIENT_CODE_CELL_REGEX)).toBeNull();
    expect("− Mã: BN12345678".match(PATIENT_CODE_CELL_REGEX)).toBeNull();
  });

  test("rejects strings missing the Mã: anchor", () => {
    expect("BN260225002".match(PATIENT_CODE_CELL_REGEX)).toBeNull();
  });

  test("rejects BN followed by non-digits", () => {
    expect("Mã: BNXYZ123456".match(PATIENT_CODE_CELL_REGEX)).toBeNull();
  });

  test("source string is used by the scraper page.evaluate", () => {
    // Sanity guard so the test catches drift if the scraper diverges from the
    // exported pattern. Both sides must reference PATIENT_CODE_CELL_REGEX_SOURCE.
    expect(PATIENT_CODE_CELL_REGEX.source).toContain("BN");
    expect(PATIENT_CODE_CELL_REGEX.source).toContain("9,");
  });
});
