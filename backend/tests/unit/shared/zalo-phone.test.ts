import { describe, test, expect } from "vitest";
import { normalizePhoneForZalo } from "../../../src/shared/zalo/send";

describe("normalizePhoneForZalo", () => {
  test("strips leading 0 and adds 84 prefix", () => {
    expect(normalizePhoneForZalo("0900000000")).toBe("84900000000");
  });

  test("strips + prefix from +84 number", () => {
    expect(normalizePhoneForZalo("+84900000000")).toBe("84900000000");
  });

  test("strips extra 0 after 84 prefix (840...)", () => {
    expect(normalizePhoneForZalo("840900000000")).toBe("84900000000");
  });

  test("passes through already-correct 84 format", () => {
    expect(normalizePhoneForZalo("84900000000")).toBe("84900000000");
  });

  test("strips spaces", () => {
    expect(normalizePhoneForZalo("036 391 3097")).toBe("84900000000");
  });

  test("strips dashes", () => {
    expect(normalizePhoneForZalo("036-391-3097")).toBe("84900000000");
  });

  test("strips dots", () => {
    expect(normalizePhoneForZalo("036.391.3097")).toBe("84900000000");
  });

  test("handles +84 with spaces", () => {
    expect(normalizePhoneForZalo("+84 363 913 097")).toBe("84900000000");
  });

  test("throws on empty string", () => {
    expect(() => normalizePhoneForZalo("")).toThrow();
  });

  test("throws on too-short number", () => {
    expect(() => normalizePhoneForZalo("123")).toThrow();
  });

  test("throws on invalid prefix after normalization", () => {
    expect(() => normalizePhoneForZalo("1234567890")).toThrow();
  });

  // Real Vietnamese mobile numbers
  test("normalizes 10-digit mobile starting with 09", () => {
    expect(normalizePhoneForZalo("0968945045")).toBe("84968945045");
  });

  test("normalizes 10-digit mobile starting with 07", () => {
    expect(normalizePhoneForZalo("0799123456")).toBe("84799123456");
  });
});
