/**
 * run-patient-detail-parser-test.ts — Unit tests for GET HTML patient parser.
 *
 * Zero network, DB, or browser navigation.
 * Run: npm run test:patient:parser
 */

import fs from "fs/promises";
import path from "path";
import { parsePatientProfileHtml } from "../patient-detail";
import { EXPECTED } from "../integration/patient-detail.expected";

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

async function main(): Promise<void> {
  const fixturePath = path.resolve("src/services/vietmis-crawler/integration/BN260225002.html");
  const html = await fs.readFile(fixturePath, "utf8");
  const parsed = parsePatientProfileHtml(html, "BN260225002");
  const expected = EXPECTED["BN260225002"];

  console.log("\nparsePatientProfileHtml");
  check("name", parsed.name, expected?.name ?? "");
  check("ageBirth", parsed.ageBirth, expected?.ageBirth ?? "");
  check("gender", parsed.gender, expected?.gender ?? "");
  check("phone", parsed.phone, expected?.phone ?? "");
  check("address", parsed.address, expected?.address ?? "");
  check("job", parsed.job, expected?.job ?? "");
  check("hasImage", parsed.imageUrl !== "", expected?.hasImage ?? false);
  check("hasNotes", parsed.notes.length > 0, expected?.hasNotes ?? false);
  check("examCount", parsed.exams.length, expected?.examCount ?? 0);
  check("firstExamPrescId", parsed.exams[0]?.prescriptionId ?? "", expected?.firstExamPrescId ?? "");
  check("fileCount", parsed.attachedFiles.length, expected?.fileCount ?? 0);
  check("firstFileDownloadPath", parsed.attachedFiles[0]?.downloadPath ?? "", expected?.firstFileDownloadPath ?? "");

  if (failed > 0) {
    console.error(`\nFAIL: ${failed} patient parser test(s) failed`);
    process.exit(1);
  }

  console.log(`\nPASS: ${passed} patient parser test(s) passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
