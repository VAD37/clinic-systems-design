import { describe, test, expect } from "vitest";
import { routeRecipient } from "../../../src/shared/notify-route";

/**
 * Debug reroute helper (S1a). Inert in release (callers pass a null override), but
 * in a debug build an override fully REPLACES the recipient so a cloned-prod DB
 * cannot leak a send to a real patient. An unset override channel → null → not sent.
 */
describe("routeRecipient (debug reroute)", () => {
  test("override with both channels set → fully redirected", () => {
    const orig = { zaloId: "real-zalo", phone: "0900000000" };
    const out = routeRecipient(orig, { zaloId: "dev-zalo", phone: "0900000000" });
    expect(out).toEqual({ zaloId: "dev-zalo", phone: "0900000000" });
  });

  test("only-phone override → phone redirected, zaloId nulled (channel not sent)", () => {
    const orig = { zaloId: "real-zalo", phone: "0900000000" };
    const out = routeRecipient(orig, { zaloId: null, phone: "0900000000" });
    expect(out).toEqual({ zaloId: null, phone: "0900000000" });
  });

  test("only-zaloId override → zaloId redirected, phone nulled (channel not sent)", () => {
    const orig = { zaloId: "real-zalo", phone: "0900000000" };
    const out = routeRecipient(orig, { zaloId: "dev-zalo", phone: null });
    expect(out).toEqual({ zaloId: "dev-zalo", phone: null });
  });

  test("no override (both null) → original destination returned unchanged", () => {
    const orig = { zaloId: "real-zalo", phone: "0900000000" };
    const out = routeRecipient(orig, { zaloId: null, phone: null });
    expect(out).toBe(orig); // identity passthrough — no copy, no mutation
    expect(out).toEqual({ zaloId: "real-zalo", phone: "0900000000" });
  });
});
