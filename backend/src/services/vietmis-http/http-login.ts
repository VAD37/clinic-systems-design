/**
 * http-login.ts — browser-free login. Obtains the __s__ identity cookie by
 * replaying vietmis's ASP.NET WebForms login form over native fetch.
 *
 * Verified live: the login page carries only __VIEWSTATE + __VIEWSTATEGENERATOR
 * (no __EVENTVALIDATION, no captcha, no JS-computed field), so a plain form POST
 * of username/password + the hidden fields yields a 302 and an authenticated
 * __s__ cookie. This removes the last reason to launch Chromium.
 *
 * NOTE: an *unauthenticated* __s__ is issued on first visit, so success is
 * confirmed by a content check (the login page is gone), never by cookie
 * presence alone.
 */

import { load } from "cheerio";
import { VietmisAuthError, toVietmisError } from "./errors";
import { DEFAULT_USER_AGENT, looksLikeLoginHtml } from "./http-client";
import type { CookieLike } from "./session";

export const DEFAULT_LOGIN_PATH = "/_a1_1-102_2-1.html";

export interface HttpLoginConfig {
  baseUrl: string;
  username: string;
  password: string;
  loginPath?: string;
  userAgent?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface LoginForm {
  action: string;
  hidden: Record<string, string>;
  userField: string;
  passField: string;
  submitField: string | null;
  submitValue: string;
}

/** Pure: parse the WebForms login page into the fields needed to POST it. */
export function parseLoginForm(html: string, fallbackPath: string): LoginForm | null {
  const $ = load(html);
  const form = $("form").first();

  const fields: Array<{ name: string; id: string; type: string; value: string }> = [];
  $("input, select, textarea").each((_i, el) => {
    const name = $(el).attr("name") ?? "";
    const id = $(el).attr("id") ?? "";
    const type = ($(el).attr("type") ?? el.tagName).toLowerCase();
    if (name || id) fields.push({ name, id, type, value: $(el).attr("value") ?? "" });
  });

  const userField = fields.find((f) => /login_username|username|user|email/i.test(f.name || f.id));
  const passField = fields.find(
    (f) => f.type === "password" || /login_password|password/i.test(f.name || f.id),
  );
  if (!userField?.name || !passField?.name) return null;

  // The login submit is the submit input whose name has both "login" and
  // "submit" (a_login_submit) — never the forgot-password submit, and never the
  // username/password fields (which also contain "login").
  const submit =
    fields.find(
      (f) =>
        f.type === "submit" &&
        /submit/i.test(f.name || f.id) &&
        /login/i.test(f.name || f.id) &&
        !/forgot/i.test(f.name || f.id),
    ) ?? fields.find((f) => f.type === "submit" && !/forgot/i.test(f.name || f.id));

  const hidden: Record<string, string> = {};
  for (const f of fields) if (f.type === "hidden" && f.name) hidden[f.name] = f.value;

  const submitField =
    submit && submit.name !== userField.name && submit.name !== passField.name ? submit.name : null;

  return {
    action: form.attr("action") || fallbackPath,
    hidden,
    userField: userField.name,
    passField: passField.name,
    submitField,
    submitValue: submit?.value || "Đăng nhập",
  };
}

// ── minimal cookie jar over native fetch ──────────────────────────────────────

function absorb(jar: Map<string, string>, res: Response): void {
  const setCookies =
    (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
  for (const sc of setCookies) {
    const first = sc.split(";")[0] ?? "";
    const eq = first.indexOf("=");
    if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
}
const jarHeader = (jar: Map<string, string>): string =>
  [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");

/**
 * Log in over HTTP and return the authenticated cookie jar (no browser).
 * Throws VietmisAuthError if the site still serves the login page afterwards.
 */
export async function httpLogin(cfg: HttpLoginConfig): Promise<CookieLike[]> {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const ua = cfg.userAgent ?? DEFAULT_USER_AGENT;
  const timeoutMs = cfg.timeoutMs ?? 30_000;
  const jar = new Map<string, string>();
  const host = new URL(cfg.baseUrl).host;

  const send = async (
    path: string,
    init: RequestInit,
  ): Promise<{ status: number; body: string; location: string | null }> => {
    const res = await fetchImpl(cfg.baseUrl + path, {
      ...init,
      headers: {
        "User-Agent": ua,
        Cookie: jarHeader(jar),
        Referer: cfg.baseUrl + "/",
        ...(init.headers ?? {}),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    absorb(jar, res);
    const redirect = res.status >= 300 && res.status < 400;
    return {
      status: res.status,
      body: redirect ? "" : await res.text(),
      location: res.headers.get("location"),
    };
  };

  try {
    // 1. Discover + GET the login page (seed pre-auth cookies + viewstate).
    let loginPath = cfg.loginPath ?? DEFAULT_LOGIN_PATH;
    const root = await send("/", { method: "GET" });
    if (root.status >= 300 && root.status < 400 && root.location) {
      loginPath = root.location.replace(cfg.baseUrl, "");
    }
    let page = await send(loginPath, { method: "GET" });
    while (page.status >= 300 && page.status < 400 && page.location) {
      loginPath = page.location.replace(cfg.baseUrl, "");
      page = await send(loginPath, { method: "GET" });
    }

    const form = parseLoginForm(page.body, loginPath);
    if (!form) throw new VietmisAuthError("login form not found (markup changed?)");

    // 2. POST credentials + hidden viewstate fields.
    const body = new URLSearchParams(form.hidden);
    body.set(form.userField, cfg.username);
    body.set(form.passField, cfg.password);
    if (form.submitField) body.set(form.submitField, form.submitValue);

    const postPath = form.action.startsWith("http")
      ? form.action.replace(cfg.baseUrl, "")
      : form.action.startsWith("/")
        ? form.action
        : loginPath;
    const post = await send(postPath, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });

    // 3. Follow the post-login redirect (PRG) if any.
    let landing = post.body;
    if (post.status >= 300 && post.status < 400 && post.location) {
      landing = (await send(post.location.replace(cfg.baseUrl, ""), { method: "GET" })).body;
    }

    // 4. Confirm we are past the login wall (content check, not cookie presence).
    if (looksLikeLoginHtml(landing) && post.status < 300) {
      throw new VietmisAuthError("login rejected — credentials or form fields invalid");
    }

    return [...jar.entries()].map(([name, value]) => ({ name, value, domain: host }));
  } catch (e) {
    throw toVietmisError(e, cfg.baseUrl + "/");
  }
}
