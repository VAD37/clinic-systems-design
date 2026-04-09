import { describe, expect, test } from "vitest";
import {
  extractPhoneNumberFromZaloResponse,
  parseMiniAppPhoneResolveBody,
} from "../../../src/services/zalo/resolve-phone";

describe("parseMiniAppPhoneResolveBody", () => {
  test("parses optional token from request body", () => {
    expect(
      parseMiniAppPhoneResolveBody({
        token: "  one-time-phone-token  ",
      }),
    ).toEqual({
      token: "one-time-phone-token",
    });
  });

  test("returns empty object for cache-only lookup (no token)", () => {
    expect(parseMiniAppPhoneResolveBody({})).toEqual({ token: undefined });
  });

  test("ignores zaloUserId if present (backend derives it from the access token)", () => {
    expect(
      parseMiniAppPhoneResolveBody({ zaloUserId: "1234567890" }),
    ).toEqual({ token: undefined });
  });

  test("returns empty object for non-object bodies", () => {
    expect(parseMiniAppPhoneResolveBody(null)).toEqual({});
    expect(parseMiniAppPhoneResolveBody("string")).toEqual({});
  });

  test("ignores token field if not a string", () => {
    expect(parseMiniAppPhoneResolveBody({ token: 42 })).toEqual({ token: undefined });
  });
});

describe("extractPhoneNumberFromZaloResponse", () => {
  test("returns phone number from a successful Zalo Graph payload", () => {
    expect(
      extractPhoneNumberFromZaloResponse({
        error: 0,
        message: "Success",
        data: {
          number: "849123456789",
        },
      }),
    ).toBe("849123456789");
  });

  test("returns null for errored or malformed payloads", () => {
    expect(extractPhoneNumberFromZaloResponse({ error: -1, message: "Expired" })).toBeNull();
    expect(extractPhoneNumberFromZaloResponse({ error: 0, data: {} })).toBeNull();
    expect(extractPhoneNumberFromZaloResponse("bad-payload")).toBeNull();
  });
});
