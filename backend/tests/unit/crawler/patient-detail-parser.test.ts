import { describe, test, expect } from "vitest";
import fs from "fs/promises";
import path from "path";
import { parsePatientProfileHtml } from "../../../src/services/vietmis-crawler/patient-detail";
import { EXPECTED } from "../../crawler/fixtures/patient-detail.expected";

describe("parsePatientProfileHtml", () => {
  test("parses BN260225002 fixture correctly", async () => {
    const fixturePath = path.resolve("tests/crawler/fixtures/BN260225002.html");
    const html = await fs.readFile(fixturePath, "utf8");
    const parsed = parsePatientProfileHtml(html, "BN260225002");
    const expected = EXPECTED["BN260225002"];

    expect(parsed.name).toBe(expected?.name ?? "");
    expect(parsed.ageBirth).toBe(expected?.ageBirth ?? "");
    expect(parsed.gender).toBe(expected?.gender ?? "");
    expect(parsed.phone).toBe(expected?.phone ?? "");
    expect(parsed.address).toBe(expected?.address ?? "");
    expect(parsed.job).toBe(expected?.job ?? "");
    expect(parsed.imageUrl !== "").toBe(expected?.hasImage ?? false);
    expect(parsed.notes.length > 0).toBe(expected?.hasNotes ?? false);
    expect(parsed.exams.length).toBe(expected?.examCount ?? 0);
    expect(parsed.exams[0]?.prescriptionId ?? "").toBe(expected?.firstExamPrescId ?? "");
    expect(parsed.attachedFiles.length).toBe(expected?.fileCount ?? 0);
    expect(parsed.attachedFiles[0]?.downloadPath ?? "").toBe(expected?.firstFileDownloadPath ?? "");
  });
});
