/**
 * run-transforms-test.ts — Unit tests for sync/clients.ts transform helpers.
 *
 * Zero dependencies: no DB, no env file.
 * Run: npm run test:transforms
 */

import { parseBirthYear, mapGender } from "../../../shared/vietmis-utils";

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

// ── parseBirthYear ─────────────────────────────────────────────────────────────

console.log("\nparseBirthYear");

check("year with age suffix",     parseBirthYear("1996 (30T)"),  1996);
check("year only",                parseBirthYear("2003"),        2003);
check("no lower bound — 1800",    parseBirthYear("1800"),        1800);
check("no upper bound — 2150",    parseBirthYear("2150"),        2150);
check("null input → null",        parseBirthYear(null),          null);
check("empty string → null",      parseBirthYear(""),            null);
check("non-numeric → null",       parseBirthYear("abc"),         null);
check("3-digit number → null",    parseBirthYear("196"),         null);
check("year embedded in text",    parseBirthYear("SN: 1985"),    1985);
check("multiple 4-digit — first", parseBirthYear("1990 1995"),   1990);

// ── mapGender ─────────────────────────────────────────────────────────────────

console.log("\nmapGender");

check("Nam → male",         mapGender("Nam"),   "male");
check("nam → male",         mapGender("nam"),   "male");
check("Nữ → female",        mapGender("Nữ"),    "female");
check("nữ → female",        mapGender("nữ"),    "female");
check("nu → female",        mapGender("nu"),    "female");
check("Nu → female",        mapGender("Nu"),    "female");
check("null → unknown",     mapGender(null),    "unknown");
check("empty → unknown",    mapGender(""),      "unknown");
check("Khác → unknown",     mapGender("Khác"),  "unknown");
check("Other → unknown",    mapGender("Other"), "unknown");
check("whitespace Nam",      mapGender("  Nam  "), "male");

// ── Summary ───────────────────────────────────────────────────────────────────

console.log(`\n${"─".repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);

if (failed > 0) {
  console.error(`\n${failed} test(s) FAILED`);
  process.exit(1);
} else {
  console.log("\nAll tests passed ✓");
}
