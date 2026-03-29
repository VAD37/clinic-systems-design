/**
 * run-parse-utils-test.ts — Unit tests for parse-utils.ts
 *
 * Zero dependencies: no DB, no env file, no browser.
 * Run: npm run test:parse-utils
 */

import {
  normalizePhone,
  parseGender,
  parseGenderAge,
  sanitizeName,
  parseUint,
  parseViDateToUnix,
} from "../parse-utils";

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

// ── normalizePhone ─────────────────────────────────────────────────────────────

console.log("\nnormalizePhone");

check(
  "name prefix + VN mobile",
  normalizePhone("CHI ( con dâu) 0938922985"),
  "+84938922985",
);
check(
  "name prefix + 0xxx",
  normalizePhone("THANH 0922787797"),
  "+84922787797",
);
check(
  "semicolon prefix",
  normalizePhone(";0933448347"),
  "+84933448347",
);
check(
  "plain 0xxx",
  normalizePhone("0968945045"),
  "+84968945045",
);
check(
  "84xxx (11 digits)",
  normalizePhone("84968945045"),
  "+84968945045",
);
check(
  "+84xxx already E.164",
  normalizePhone("+84968945045"),
  "+84968945045",
);
check(
  "too short — 9 digits",
  normalizePhone("(123456789)"),
  null,
);
check(
  "US number — reject",
  normalizePhone("+1(628)8679344"),
  null,
);
check(
  "Cambodia — reject",
  normalizePhone("+855715636363"),
  null,
);
check(
  "0 prefix but fails [3-9] check",
  normalizePhone("0123456789"),
  null,
);
check(
  "empty string",
  normalizePhone(""),
  null,
);
check(
  "spaces only",
  normalizePhone("   "),
  null,
);
check(
  "dashes and dots in VN number",
  normalizePhone("0968-945.045"),
  "+84968945045",
);

// ── parseGender ───────────────────────────────────────────────────────────────

console.log("\nparseGender");

check("Nam → male",    parseGender("Nam"),  "male");
check("nam → male",    parseGender("nam"),  "male");
check("NAM → male",    parseGender("NAM"),  "male");
check("Nữ → female",   parseGender("Nữ"),   "female");
check("nữ → female",   parseGender("nữ"),   "female");
check("nu → female",   parseGender("nu"),   "female");
check("Nu → female",   parseGender("Nu"),   "female");
check("empty → null",  parseGender(""),     null);
check("Khác → null",   parseGender("Khác"), null);
check("Other → null",  parseGender("Other"), null);

// ── parseGenderAge ─────────────────────────────────────────────────────────────

console.log("\nparseGenderAge");

check(
  "(Nam - 103)",
  parseGenderAge("(Nam - 103)"),
  { genderRaw: "Nam", age: 103 },
);
check(
  "(Nữ - 45)",
  parseGenderAge("(Nữ - 45)"),
  { genderRaw: "Nữ", age: 45 },
);
check(
  "(Nam) — no age",
  parseGenderAge("(Nam)"),
  { genderRaw: "Nam", age: null },
);
check(
  "empty string",
  parseGenderAge(""),
  { genderRaw: "", age: null },
);
check(
  "em dash separator",
  parseGenderAge("(Nam – 30)"),
  { genderRaw: "Nam", age: 30 },
);

// ── parseUint ─────────────────────────────────────────────────────────────────

console.log("\nparseUint");

check("\"42\"",        parseUint("42"),      42);
check("\"0\"",         parseUint("0"),       0);
check("\" 7 \"",       parseUint(" 7 "),     7);
check("\"1,000\"",     parseUint("1,000"),   1000);
check("empty → null",  parseUint(""),        null);
check("\"abc\" → null", parseUint("abc"),    null);
check("\"3.5\" → 35 (dot is separator)", parseUint("3.5"), 35);
check("\"-1\" → null",  parseUint("-1"),     null);

// ── sanitizeName ─────────────────────────────────────────────────────────────

console.log("\nsanitizeName");

check(
  "plain name — unchanged",
  sanitizeName("Nguyễn Văn A"),
  "Nguyễn Văn A",
);
check(
  "null bytes stripped",
  sanitizeName("ABC\x00DEF"),
  "ABCDEF",
);
check(
  "control chars → space, collapsed",
  sanitizeName("A\x01B\x02C"),
  "A B C",
);
check(
  "double spaces collapsed",
  sanitizeName("A  B   C"),
  "A B C",
);
check(
  "parens preserved (staff notation)",
  sanitizeName("PHƯỢNG (con gái)"),
  "PHƯỢNG (con gái)",
);
check(
  "truncation at 200 chars",
  sanitizeName("A".repeat(210)),
  "A".repeat(200),
);
check(
  "truncation at custom maxLen",
  sanitizeName("Hello World", 5),
  "Hello",
);
check(
  "empty string",
  sanitizeName(""),
  "",
);
check(
  "leading/trailing spaces trimmed",
  sanitizeName("  Nguyễn  "),
  "Nguyễn",
);

// ── parseViDateToUnix ─────────────────────────────────────────────────────────

console.log("\nparseViDateToUnix");

// Reference: new Date(2024, 0, 15, 8, 30, 0, 0) = Jan 15 2024 08:30 local
const jan15_2024_0830 = Math.floor(new Date(2024, 0, 15, 8, 30, 0, 0).getTime() / 1000);
const jan15_2024_0000 = Math.floor(new Date(2024, 0, 15, 0, 0, 0, 0).getTime() / 1000);

check(
  "DD/MM/YYYY HH:mm",
  parseViDateToUnix("15/01/2024 08:30"),
  jan15_2024_0830,
);
check(
  "DD/MM/YYYY without time",
  parseViDateToUnix("15/01/2024"),
  jan15_2024_0000,
);
check(
  "empty → null",
  parseViDateToUnix(""),
  null,
);
check(
  "invalid format → null",
  parseViDateToUnix("not-a-date"),
  null,
);
check(
  "invalid month 13 → null",
  parseViDateToUnix("01/13/2024"),
  null,
);

// ── Summary ───────────────────────────────────────────────────────────────────

console.log(`\n${"─".repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);

if (failed > 0) {
  console.error(`\n${failed} test(s) FAILED`);
  process.exit(1);
} else {
  console.log("\nAll tests passed ✓");
}
