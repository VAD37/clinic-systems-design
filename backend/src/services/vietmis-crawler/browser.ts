import { chromium, type Browser, type BrowserContext } from "playwright";
import { config } from "../../shared/config";

let browser: Browser | null = null;
let context: BrowserContext | null = null;

// Default ceilings for Playwright's auto-waiting actions and navigations. These
// catch most hangs at the source with a clean TimeoutError. NOTE: one-shot
// queries like `locator.count()` and `page.evaluate()` do NOT honour these —
// they have no implicit timeout — so callers of those must bound them
// explicitly (see auth.ts) and the scheduler wraps each whole crawler job in a
// wall-clock timeout as the final backstop.
const NAV_TIMEOUT_MS    = 60 * 1000;  // page.goto / waitForNavigation
const ACTION_TIMEOUT_MS = 30 * 1000;  // click / fill / waitForSelector

export async function getBrowserContext(): Promise<BrowserContext> {
  if (context) return context;

  browser = await chromium.launch({
    headless: config.vietmis.headless,
    args: [
      "--no-sandbox",            // required on RPi5 / Linux docker
      "--disable-setuid-sandbox",
    ],
  });

  context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36",
    viewport: { width: 1280, height: 800 },
  });

  context.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  context.setDefaultTimeout(ACTION_TIMEOUT_MS);

  return context;
}

export async function closeBrowser(): Promise<void> {
  // Null the singletons FIRST so that even if teardown hangs on a wedged
  // Chromium, the next getBrowserContext() launches a fresh browser instead of
  // handing back a dead one.
  const c = context;
  const b = browser;
  context = null;
  browser = null;
  // Closing an already-closed/crashed context or browser is a no-op, not a
  // failure — swallow it. Otherwise a benign teardown hiccup fails the whole
  // job, leaving scheduler_run_log without a fresh row and tripping the
  // liveness healthcheck (and it's also called twice: inner finally + guard).
  try {
    await c?.close();
  } catch {
    /* already closed / crashed */
  }
  try {
    await b?.close();
  } catch {
    /* already closed / crashed */
  }
}
