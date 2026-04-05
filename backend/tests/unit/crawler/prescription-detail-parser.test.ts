import { describe, test, expect } from "vitest";
import fs from "fs/promises";
import path from "path";
import { parsePrescDetailHtml } from "../../../src/services/vietmis-crawler/prescription-detail";
import { EXPECTED } from "../../crawler/fixtures/prescription-detail.expected";

describe("parsePrescDetailHtml", () => {
  test("parses DT260225004 fixture correctly", async () => {
    const fixturePath = path.resolve("tests/crawler/fixtures/DT260225004.html");
    const html = await fs.readFile(fixturePath, "utf8");
    const parsed = parsePrescDetailHtml(html);
    const expected = EXPECTED["DT260225004"];

    const get = (...keys: string[]): string => {
      for (const key of keys) {
        const found = Object.keys(parsed.header).find((h) => h.toLowerCase().includes(key.toLowerCase()));
        if (found) return parsed.header[found] ?? "";
      }
      return "";
    };

    expect(get("họ tên", "bệnh nhân")).toBe(expected?.patientName ?? "");
    expect(get("điện thoại", "phone")).toBe(expected?.phone ?? "");
    expect(get("chẩn đoán", "diagnosis")).toBe(expected?.diagnosis ?? "");
    expect(parsed.medicineRows.length).toBe(expected?.medicineCount ?? 0);
    expect(parsed.medicineRows[0]?.[1] ?? "").toBe(expected?.firstMedicineName ?? "");
    expect(parsed.medicineRows[0]?.[2] ?? "").toBe(expected?.firstMedicineQty ?? "");
    expect(parsed.medicineRows[0]?.[3] ?? "").toBe(expected?.firstMedicineUnit ?? "");
    expect(parsed.medicineRows[0]?.[4] ?? "").toBe(expected?.firstMedicineUsage ?? "");
  });
});
