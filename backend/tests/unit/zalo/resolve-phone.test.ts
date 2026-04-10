import { describe, expect, test } from "vitest";
import { extractPhoneNumberFromZaloResponse } from "../../../src/services/zalo/resolve-phone";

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
