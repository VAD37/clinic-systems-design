import { describe, test, expect } from "vitest";
import fs from "fs/promises";
import path from "path";
import { parseMedicineDetailHtml } from "../../../src/services/vietmis-crawler/medicine-detail";
import { EXPECTED } from "../../crawler/fixtures/medicine-detail.expected";

describe("parseMedicineDetailHtml", () => {
  test("parses medicine 38 (Ultracet) fixture correctly", async () => {
    const fixturePath = path.resolve("tests/crawler/fixtures/drug_body_edit.html");
    const html = await fs.readFile(fixturePath, "utf8");

    const parsed = parseMedicineDetailHtml(html);
    const expected = EXPECTED[38];

    expect(parsed.medicineId).toBe(expected.medicineId);
    expect(parsed.code).toBe(expected.code);
    expect(parsed.medName).toBe(expected.medName);
    expect(parsed.unit).toBe(expected.unit);
    expect(parsed.packagingNote).toBe(expected.packagingNote);
    expect(parsed.sellPrice).toBe(expected.sellPrice);
    expect(parsed.inputPrice).toBe(expected.inputPrice);
    expect(parsed.howToUse).toBe(expected.howToUse);
    expect(parsed.defaultQtyPerDay).toBe(expected.defaultQtyPerDay);
    expect(parsed.category).toBe(expected.category);
    expect(parsed.categoryId).toBe(expected.categoryId);
  });
});
