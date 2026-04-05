import { describe, test, expect } from "vitest";
import { parseBirthYear, mapGender } from "../../../src/shared/vietmis-utils";

describe("parseBirthYear", () => {
  test("year with age suffix", () => expect(parseBirthYear("1996 (30T)")).toBe(1996));
  test("year only", () => expect(parseBirthYear("2003")).toBe(2003));
  test("no lower bound — 1800", () => expect(parseBirthYear("1800")).toBe(1800));
  test("no upper bound — 2150", () => expect(parseBirthYear("2150")).toBe(2150));
  test("null input → null", () => expect(parseBirthYear(null)).toBeNull());
  test("empty string → null", () => expect(parseBirthYear("")).toBeNull());
  test("non-numeric → null", () => expect(parseBirthYear("abc")).toBeNull());
  test("3-digit number → null", () => expect(parseBirthYear("196")).toBeNull());
  test("year embedded in text", () => expect(parseBirthYear("SN: 1985")).toBe(1985));
  test("multiple 4-digit — first", () => expect(parseBirthYear("1990 1995")).toBe(1990));
});

describe("mapGender", () => {
  test("Nam → male", () => expect(mapGender("Nam")).toBe("male"));
  test("nam → male", () => expect(mapGender("nam")).toBe("male"));
  test("Nữ → female", () => expect(mapGender("Nữ")).toBe("female"));
  test("nữ → female", () => expect(mapGender("nữ")).toBe("female"));
  test("nu → female", () => expect(mapGender("nu")).toBe("female"));
  test("Nu → female", () => expect(mapGender("Nu")).toBe("female"));
  test("null → other", () => expect(mapGender(null)).toBe("other"));
  test("empty → other", () => expect(mapGender("")).toBe("other"));
  test("Khác → other", () => expect(mapGender("Khác")).toBe("other"));
  test("Other → other", () => expect(mapGender("Other")).toBe("other"));
  test("whitespace Nam → other (no trim)", () => expect(mapGender("  Nam  ")).toBe("other"));
});
