import { describe, test, expect } from "vitest";
import { parseBirthYear, mapGender } from "../../../src/shared/vietmis-utils";

describe("parseBirthYear", () => {
  test("1996 (30T)", () => expect(parseBirthYear("1996 (30T)")).toBe(1996));
  test("1949 (77T)", () => expect(parseBirthYear("1949 (77T)")).toBe(1949));
  test("null input", () => expect(parseBirthYear(null)).toBeNull());
  test("empty string", () => expect(parseBirthYear("")).toBeNull());
  test("no year", () => expect(parseBirthYear("(30T)")).toBeNull());
});

describe("mapGender", () => {
  test("Nam → male", () => expect(mapGender("Nam")).toBe("male"));
  test("Nữ → female", () => expect(mapGender("Nữ")).toBe("female"));
  test("nu → female", () => expect(mapGender("nu")).toBe("female"));
  test("null → other", () => expect(mapGender(null)).toBe("other"));
  test("other → other", () => expect(mapGender("other")).toBe("other"));
});
