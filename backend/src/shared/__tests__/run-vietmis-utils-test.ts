/**
 * run-vietmis-utils-test.ts — Console-only unit tests for vietmis-utils.
 * Run: npm run test:utils
 */
import { parseBirthYear, mapGender } from "../vietmis-utils";

let passed = 0;
let failed = 0;

function assert(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    failed++;
  }
}

console.log("\nparseBirthYear");
assert("1996 (30T)", parseBirthYear("1996 (30T)"), 1996);
assert("1949 (77T)", parseBirthYear("1949 (77T)"), 1949);
assert("null input", parseBirthYear(null), null);
assert("empty string", parseBirthYear(""), null);
assert("no year", parseBirthYear("(30T)"), null);

console.log("\nmapGender");
assert("Nam → male", mapGender("Nam"), "male");
assert("Nữ → female", mapGender("Nữ"), "female");
assert("nu → female", mapGender("nu"), "female");
assert("null → unknown", mapGender(null), "unknown");
assert("other → unknown", mapGender("other"), "unknown");

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
