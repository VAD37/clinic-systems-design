/**
 * shared/headless.ts — Decide whether the Playwright crawler runs headless.
 *
 * Pure so it can be unit-tested without loading the whole config module (which
 * reads env files on import). config.ts wires the real env values in.
 *
 * Why this exists: a headed Chromium needs an X server ($DISPLAY). In a headless
 * container there is none, so a headed launch aborts immediately with
 * "Missing X server or $DISPLAY" — and because every crawler job shares the one
 * getBrowserContext() singleton, that kills the entire crawler. In prod that flag
 * was left at `false` after a debug session and silently took the crawler down for
 * ~29 days. So headed is honoured ONLY when a DISPLAY is actually present;
 * otherwise we force headless (and flag it, so browser.ts can warn).
 */

export interface HeadlessResolution {
  /** The value to pass to chromium.launch({ headless }). */
  headless: boolean;
  /** True when the operator asked for headed but no DISPLAY exists, so we overrode. */
  forced: boolean;
}

export function resolveHeadless(
  crawlerHeadless: string | undefined,
  display: string | undefined,
): HeadlessResolution {
  const wantHeadless = (crawlerHeadless ?? "true") !== "false";
  const hasDisplay = Boolean(display && display.trim() !== "");
  return {
    headless: wantHeadless || !hasDisplay,
    forced: !wantHeadless && !hasDisplay,
  };
}
