import { describe, test, expect } from "vitest";
import { resolveHeadless } from "../../../src/shared/headless";

/**
 * The prod incident this guards against: CRAWLER_HEADLESS=false was left in the
 * production env after a debug session. In a container with no X server, a headed
 * Chromium aborts at launch ("Missing X server or $DISPLAY"), so EVERY crawler job
 * (all funnel through the one getBrowserContext singleton) died for ~29 days.
 *
 * The fix: headed mode is only honoured when a DISPLAY actually exists. A stray
 * flag can no longer take the whole crawler down.
 */
describe("resolveHeadless", () => {
  test("defaults to headless when CRAWLER_HEADLESS is unset", () => {
    const r = resolveHeadless(undefined, undefined);
    expect(r.headless).toBe(true);
    expect(r.forced).toBe(false);
  });

  test("honours headed (CRAWLER_HEADLESS=false) only when a DISPLAY is present", () => {
    const r = resolveHeadless("false", ":0");
    expect(r.headless).toBe(false);
    expect(r.forced).toBe(false);
  });

  test("forces headless when headed is requested but no DISPLAY exists (prod footgun guard)", () => {
    const r = resolveHeadless("false", undefined);
    expect(r.headless).toBe(true); // headed is impossible without an X server → override
    expect(r.forced).toBe(true); // lets browser.ts log a loud warning
  });

  test("explicit CRAWLER_HEADLESS=true stays headless regardless of DISPLAY", () => {
    const r = resolveHeadless("true", ":0");
    expect(r.headless).toBe(true);
    expect(r.forced).toBe(false);
  });

  test("treats an empty/whitespace DISPLAY as no display", () => {
    const r = resolveHeadless("false", "  ");
    expect(r.headless).toBe(true);
    expect(r.forced).toBe(true);
  });
});
