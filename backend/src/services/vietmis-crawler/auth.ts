import fs from "fs/promises";
import path from "path";
import type { BrowserContext, Page } from "playwright";
import { config } from "../../shared/config";
import { withTimeout } from "../../shared/timeout";

const SESSION_PATH = path.resolve(config.vietmis.sessionFile);

// `locator.count()` is a one-shot protocol query with NO implicit timeout: on
// an unresponsive page (e.g. after a session expired and vietmis served an odd
// login/redirect page) it can hang forever. This bound is what turned a routine
// cookie expiry into a 33-day outage — keep it small so we fall through to the
// re-login path quickly instead of hanging.
const LOGIN_CHECK_TIMEOUT_MS = 15 * 1000;

/**
 * Attempts to restore a saved session, otherwise does a full login.
 * Returns a logged-in page.
 */
export async function getLoggedInPage(context: BrowserContext): Promise<Page> {
  try {
    const raw = await fs.readFile(SESSION_PATH, "utf-8");
    const cookies = JSON.parse(raw);
    await context.addCookies(cookies);
    console.log(`[crawler] session loaded from file (${cookies.length} cookies)`);
  } catch (e) {
    console.log("[crawler] no session file or invalid format:", (e as Error).message);
  }

  const page = await context.newPage();
  await page.goto(config.vietmis.baseUrl, { waitUntil: "networkidle" });
  console.log("[crawler] after goto, URL:", page.url());

  const isLoggedIn = await checkLoggedIn(page);
  console.log("[crawler] isLoggedIn:", isLoggedIn);

  if (!isLoggedIn) {
    await login(page);
    const cookies = await context.cookies();
    await fs.writeFile(SESSION_PATH, JSON.stringify(cookies, null, 2));
    console.log(`[crawler] session saved (${cookies.length} cookies)`);
  } else {
    console.log("[crawler] session valid, skipping login");
  }

  return page;
}

async function checkLoggedIn(page: Page): Promise<boolean> {
  // #mmenu_profile_link is only present when logged in.
  // Bounded: a hung count() on an unresponsive page must not block forever —
  // on timeout we treat the session as invalid so getLoggedInPage re-logs in.
  try {
    return await withTimeout(
      "checkLoggedIn",
      LOGIN_CHECK_TIMEOUT_MS,
      () => page.locator("#mmenu_profile_link").count().then((n) => n > 0),
    );
  } catch (e) {
    console.log("[crawler] checkLoggedIn timed out/failed — treating as not logged in:", (e as Error).message);
    return false;
  }
}

/** Returns true if the current page looks like the login page. */
async function checkOnLoginPage(page: Page): Promise<boolean> {
  // Use the known login form fields; fall back to text heuristics if layout ever changes
  const hasLoginForm = await page.locator("#a_login_username, #a_login_password").count().then((n) => n > 0);
  if (hasLoginForm) return true;

  const text = await page.evaluate(() => document.body.innerText.toLowerCase());
  return text.includes("quên mật khẩu") || text.includes("forgot password") || text.includes("tên đăng nhập");
}

async function login(page: Page): Promise<void> {
  const username = config.vietmis.username();
  const password = config.vietmis.password();

  console.log("[crawler] logging in...");

  // We're already on the page after the base URL redirect — check if it's the login page.
  // If not (e.g. redirect target changed), fall back to the known login path.
  const onLogin = await checkOnLoginPage(page);
  if (!onLogin) {
    console.log("[crawler] not on login page, trying fallback URL...");
    await page.goto(`${config.vietmis.baseUrl}/_a1_1-102_2-1.html`, { waitUntil: "networkidle" });
    const onLoginFallback = await checkOnLoginPage(page);
    if (!onLoginFallback) throw new Error("[crawler] could not find login page");
  }

  console.log(`[crawler] login page detected at: ${page.url()}`);

  await page.fill("#a_login_username", username);
  await page.fill("#a_login_password", password);
  await Promise.all([
    page.waitForNavigation({ waitUntil: "networkidle", timeout: 30000 }),
    page.click("#a_btn_submit"),
  ]);

  console.log("[crawler] post-login URL:", page.url());
  console.log("[crawler] post-login title:", await page.title());

  // Dump top-level structure to identify logged-in indicators
  const topLinks = await page.evaluate(() =>
    Array.from(document.querySelectorAll("a[href], [id], .nav, .menu, .header, .sidebar"))
      .slice(0, 30)
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        id: el.id || null,
        cls: typeof el.className === "string" ? el.className.trim().split(/\s+/).slice(0, 3).join(".") : null,
        text: el.textContent?.trim().slice(0, 50) || null,
        href: (el as HTMLAnchorElement).href || null,
      }))
  );
  console.log("[crawler] post-login elements:\n", JSON.stringify(topLinks, null, 2));

  const ok = await checkLoggedIn(page);
  if (ok) {
    console.log("[crawler] login successful");
    return;
  }

  // checkLoggedIn didn't confirm a session. Split the two causes so a probe can tell
  // a real login break from a stale selector:
  //   - Site STILL serving the login page after we submitted credentials → an
  //     unambiguous login failure (bad credentials, or the form was re-served).
  //     Throw so the run is recorded ok=false with a login-distinct error_msg the
  //     healthcheck `vietmis-login` probe matches ("vietmis login failed").
  //   - Off the login page but #mmenu_profile_link absent → most likely a
  //     checkLoggedIn false-negative (selector drift) on an otherwise-working
  //     session. Stay non-fatal (warn + proceed), so a stale selector can't kill an
  //     actually-logged-in crawl.
  const stillOnLoginPage = await checkOnLoginPage(page);
  if (stillOnLoginPage) {
    throw new Error("[crawler] vietmis login failed — credentials rejected or login form re-served");
  }
  console.warn(
    "[crawler] WARNING: could not confirm login — off the login page but #mmenu_profile_link absent; checkLoggedIn selectors may need updating (proceeding)",
  );
}
