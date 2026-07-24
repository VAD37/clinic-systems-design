import { describe, test, expect } from "vitest";
import {
  normalizePhone,
  parseGender,
  parseGenderAge,
  sanitizeName,
  parseUint,
  parseViDateToUnix,
} from "../../../src/services/vietmis-crawler/parse-utils";

describe("normalizePhone", () => {
  test("name prefix + VN mobile", () => expect(normalizePhone("CHI ( con dâu) 0938922985")).toBe("+84938922985"));
  test("name prefix + 0xxx", () => expect(normalizePhone("THANH 0922787797")).toBe("+84922787797"));
  test("semicolon prefix", () => expect(normalizePhone(";0933448347")).toBe("+84933448347"));
  test("plain 0xxx", () => expect(normalizePhone("0968945045")).toBe("+84968945045"));
  test("84xxx (11 digits)", () => expect(normalizePhone("84968945045")).toBe("+84968945045"));
  test("+84xxx already E.164", () => expect(normalizePhone("+84968945045")).toBe("+84968945045"));
  test("too short — 9 digits", () => expect(normalizePhone("(123456789)")).toBeNull());
  test("US number — reject", () => expect(normalizePhone("+1(628)8679344")).toBeNull());
  test("Cambodia — reject", () => expect(normalizePhone("+855715636363")).toBeNull());
  test("0 prefix but fails [3-9] check", () => expect(normalizePhone("0123456789")).toBeNull());
  test("empty string", () => expect(normalizePhone("")).toBeNull());
  test("spaces only", () => expect(normalizePhone("   ")).toBeNull());
  test("dashes and dots in VN number", () => expect(normalizePhone("0968-945.045")).toBe("+84968945045"));
  test("double-prefix typo +84 0xxx", () => expect(normalizePhone("+84 0900000000")).toBe("+84900000000"));
  test("double-prefix typo +840xxx (no space)", () => expect(normalizePhone("+840900000000")).toBe("+84900000000"));
  test("double-prefix typo + invalid mobile prefix still rejects", () => expect(normalizePhone("+84 0123456789")).toBeNull());
});

describe("parseGender", () => {
  test("Nam → male", () => expect(parseGender("Nam")).toBe("male"));
  test("nam → male", () => expect(parseGender("nam")).toBe("male"));
  test("NAM → male", () => expect(parseGender("NAM")).toBe("male"));
  test("Nữ → female", () => expect(parseGender("Nữ")).toBe("female"));
  test("nữ → female", () => expect(parseGender("nữ")).toBe("female"));
  test("nu → female", () => expect(parseGender("nu")).toBe("female"));
  test("Nu → female", () => expect(parseGender("Nu")).toBe("female"));
  test("empty �� other", () => expect(parseGender("")).toBe("other"));
  test("Khác → other", () => expect(parseGender("Khác")).toBe("other"));
  test("Other → other", () => expect(parseGender("Other")).toBe("other"));
});

describe("parseGenderAge", () => {
  test("(Nam - 103)", () => expect(parseGenderAge("(Nam - 103)")).toEqual({ genderRaw: "Nam", age: 103 }));
  test("(Nữ - 45)", () => expect(parseGenderAge("(Nữ - 45)")).toEqual({ genderRaw: "Nữ", age: 45 }));
  test("(Nam) — no age", () => expect(parseGenderAge("(Nam)")).toEqual({ genderRaw: "Nam", age: null }));
  test("empty string", () => expect(parseGenderAge("")).toEqual({ genderRaw: "", age: null }));
  test("em dash separator", () => expect(parseGenderAge("(Nam – 30)")).toEqual({ genderRaw: "Nam", age: 30 }));
});

describe("parseUint", () => {
  test('"42"', () => expect(parseUint("42")).toBe(42));
  test('"0"', () => expect(parseUint("0")).toBe(0));
  test('" 7 "', () => expect(parseUint(" 7 ")).toBe(7));
  test('"1,000"', () => expect(parseUint("1,000")).toBe(1000));
  test("empty → null", () => expect(parseUint("")).toBeNull());
  test('"abc" → null', () => expect(parseUint("abc")).toBeNull());
  test('"3.5" → 35 (dot is separator)', () => expect(parseUint("3.5")).toBe(35));
  test('"-1" → null', () => expect(parseUint("-1")).toBeNull());
});

describe("sanitizeName", () => {
  test("plain name — unchanged", () => expect(sanitizeName("Nguyễn Văn A")).toBe("Nguyễn Văn A"));
  test("null bytes stripped", () => expect(sanitizeName("ABC\x00DEF")).toBe("ABCDEF"));
  test("control chars → space, collapsed", () => expect(sanitizeName("A\x01B\x02C")).toBe("A B C"));
  test("double spaces collapsed", () => expect(sanitizeName("A  B   C")).toBe("A B C"));
  test("parens preserved (staff notation)", () => expect(sanitizeName("PHƯỢNG (con gái)")).toBe("PHƯỢNG (con gái)"));
  test("truncation at 200 chars", () => expect(sanitizeName("A".repeat(210))).toBe("A".repeat(200)));
  test("truncation at custom maxLen", () => expect(sanitizeName("Hello World", 5)).toBe("Hello"));
  test("empty string", () => expect(sanitizeName("")).toBe(""));
  test("leading/trailing spaces trimmed", () => expect(sanitizeName("  Nguyễn  ")).toBe("Nguyễn"));
});

describe("parseViDateToUnix", () => {
  // parseViDate converts VN wall-time (UTC+7) to a fixed UTC instant, so the
  // expected value must be TZ-independent. The old `new Date(2024,0,15,8,30)`
  // used the process-local TZ — it only matched on a VN-set machine and drifted
  // 7h in UTC CI. Express the expected instant explicitly in UTC (VN 08:30 =
  // 01:30 UTC; VN 00:00 = previous day 17:00 UTC).
  const jan15_2024_0830 = Math.floor(Date.UTC(2024, 0, 15, 8 - 7, 30, 0, 0) / 1000);
  const jan15_2024_0000 = Math.floor(Date.UTC(2024, 0, 15, 0 - 7, 0, 0, 0) / 1000);

  test("DD/MM/YYYY HH:mm", () => expect(parseViDateToUnix("15/01/2024 08:30")).toBe(jan15_2024_0830));
  test("DD/MM/YYYY without time", () => expect(parseViDateToUnix("15/01/2024")).toBe(jan15_2024_0000));
  test("empty → null", () => expect(parseViDateToUnix("")).toBeNull());
  test("invalid format → null", () => expect(parseViDateToUnix("not-a-date")).toBeNull());
  test("invalid month 13 → null", () => expect(parseViDateToUnix("01/13/2024")).toBeNull());
});
