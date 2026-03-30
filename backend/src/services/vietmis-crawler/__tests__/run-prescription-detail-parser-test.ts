/**
 * run-prescription-detail-parser-test.ts — Unit tests for GET HTML prescription parser.
 *
 * Zero network, DB, or browser navigation.
 * Run: npm run test:prescription:parser
 */

import fs from "fs/promises";
import path from "path";
import { parsePrescDetailHtml } from "../prescription-detail";
import { EXPECTED } from "../integration/prescription-detail.expected";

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
  const fixturePath = path.resolve("src/services/vietmis-crawler/integration/DT260225004.html");
  const html = await fs.readFile(fixturePath, "utf8");
  const parsed = parsePrescDetailHtml(html);
  const expected = EXPECTED["DT260225004"];

  const get = (...keys: string[]): string => {
    for (const key of keys) {
      const found = Object.keys(parsed.header).find((headerKey) =>
        headerKey.toLowerCase().includes(key.toLowerCase()),
      );
      if (found) return parsed.header[found] ?? "";
    }
    return "";
  };

  console.log("\nparsePrescDetailHtml");
  check("patientName", get("họ tên", "bệnh nhân"), expected?.patientName ?? "");
  check("phone", get("điện thoại", "phone"), expected?.phone ?? "");
  check("diagnosis", get("chẩn đoán", "diagnosis"), expected?.diagnosis ?? "");
  check("medicineCount", parsed.medicineRows.length, expected?.medicineCount ?? 0);
  check("firstMedicineName", parsed.medicineRows[0]?.[1] ?? "", expected?.firstMedicineName ?? "");
  check("firstMedicineQty", parsed.medicineRows[0]?.[2] ?? "", expected?.firstMedicineQty ?? "");
  check("firstMedicineUnit", parsed.medicineRows[0]?.[3] ?? "", expected?.firstMedicineUnit ?? "");
  check("firstMedicineUsage", parsed.medicineRows[0]?.[4] ?? "", expected?.firstMedicineUsage ?? "");

  if (failed > 0) {
    console.error(`\nFAIL: ${failed} prescription parser test(s) failed`);
    process.exit(1);
  }

  console.log(`\nPASS: ${passed} prescription parser test(s) passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
