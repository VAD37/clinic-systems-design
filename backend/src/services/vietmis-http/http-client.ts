/**
 * http-client.ts — cookie-authenticated HTTP for vietmis, NO browser.
 *
 * vietmis is old ASP.NET WebForms: there is no JSON API. Every "XHR" returns
 * HTML (a full page or an ajaxh.axd fragment). This module fetches that HTML
 * with the identity-key cookie attached, applies a deadline + bounded retries,
 * and maps every failure onto a typed VietmisError. Parsing HTML → typed structs
 * lives in the per-entity modules (activity.ts / patient.ts / prescription.ts).
 *
 * Pure w.r.t. config: everything it needs is passed in via HttpContext, so it is
 * unit-testable by injecting a `fetchImpl`.
 */

import {
  VietmisAuthError,
  VietmisHttpError,
  VietmisNotFoundError,
  VietmisError,
  isTransient,
  toVietmisError,
} from "./errors";

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36";

export interface HttpContext {
  /** e.g. "https://clinic.vietmis.vn" (no trailing slash). */
  baseUrl: string;
  /** Serialized cookie header, e.g. "__s__=...; __tv_ck_lang=vi". The identity key. */
  cookieHeader: string;
  userAgent?: string;
  /** Per-request deadline in ms (default 30_000). */
  timeoutMs?: number;
  /** Retry attempts for transient failures — network/timeout/5xx (default 2). */
  retries?: number;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/** Detect vietmis's login page — the tell that our cookie is no longer valid. */
export function looksLikeLoginHtml(html: string): boolean {
  const l = html.toLowerCase();
  return (
    l.includes("a_login_username") ||
    l.includes("a_login_password") ||
    l.includes("quên mật khẩu") ||
    l.includes("forgot password") ||
    l.includes("tên đăng nhập")
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RawRequest {
  method: "GET" | "POST";
  path: string;
  body?: string;
}

/**
 * Perform one request and return the response body as text, or throw a typed
 * VietmisError. Retries transient failures with linear backoff; never retries
 * auth/4xx (those need a re-login or are permanent).
 */
async function requestText(ctx: HttpContext, reqInit: RawRequest): Promise<string> {
  const url = ctx.baseUrl + reqInit.path;
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const retries = ctx.retries ?? 2;
  const timeoutMs = ctx.timeoutMs ?? 30_000;

  const headers: Record<string, string> = {
    Cookie: ctx.cookieHeader,
    "User-Agent": ctx.userAgent ?? DEFAULT_USER_AGENT,
    Referer: ctx.baseUrl + "/",
  };
  if (reqInit.method === "POST") {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    headers["X-Requested-With"] = "XMLHttpRequest";
  }

  let lastError: VietmisError | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: reqInit.method,
        headers,
        body: reqInit.body,
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });

      const text = await res.text();

      if (res.status === 404) {
        // Not transient — do not retry.
        throw new VietmisNotFoundError(`404 for ${reqInit.path}`, { status: 404, url });
      }
      if (!res.ok) {
        const e = new VietmisHttpError(`HTTP ${res.status} for ${reqInit.path}`, {
          status: res.status,
          url,
        });
        if (isTransient(e) && attempt < retries) {
          lastError = e;
          await sleep(300 * (attempt + 1));
          continue;
        }
        throw e;
      }
      if (looksLikeLoginHtml(text)) {
        // Auth failure — caller re-authenticates and retries once. Not retried here.
        throw new VietmisAuthError(`login page returned for ${reqInit.path} — session invalid`, {
          status: res.status,
          url,
        });
      }
      return text;
    } catch (e) {
      const ve = toVietmisError(e, url);
      if (isTransient(ve) && attempt < retries) {
        lastError = ve;
        await sleep(300 * (attempt + 1));
        continue;
      }
      throw ve;
    }
  }

  // Exhausted retries on a transient error.
  throw lastError ?? new VietmisError("network", `request failed for ${reqInit.path}`, { url });
}

/** GET a path, returning the HTML body (throws VietmisError on failure). */
export function httpGetHtml(ctx: HttpContext, path: string): Promise<string> {
  return requestText(ctx, { method: "GET", path });
}

/**
 * GET binary bytes over the authenticated session (patient image / attached
 * file). vietmis serves these as plain cookie-authenticated URLs — the same GET
 * the browser path did via `context.request.get`, just without Chromium.
 *
 * `urlOrPath` may be absolute (patient image URLs are) or a site-relative path
 * (attachment download paths); an absolute URL is used verbatim, otherwise it is
 * prefixed with `ctx.baseUrl`.
 *
 * When the cookie is invalid vietmis answers 200 with the login HTML page — for a
 * binary GET that would silently corrupt the asset, so a `text/html` content-type
 * is treated as an auth failure (thrown VietmisAuthError → caller re-auths once),
 * mirroring `looksLikeLoginHtml` on the text path. Transient failures retry with
 * the same linear backoff as `requestText`.
 */
export async function httpGetBinary(ctx: HttpContext, urlOrPath: string): Promise<Buffer> {
  const url = /^https?:\/\//i.test(urlOrPath) ? urlOrPath : ctx.baseUrl + urlOrPath;
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const retries = ctx.retries ?? 2;
  const timeoutMs = ctx.timeoutMs ?? 30_000;

  const headers: Record<string, string> = {
    Cookie: ctx.cookieHeader,
    "User-Agent": ctx.userAgent ?? DEFAULT_USER_AGENT,
    Referer: ctx.baseUrl + "/",
  };

  let lastError: VietmisError | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status === 404) {
        throw new VietmisNotFoundError(`404 for ${url}`, { status: 404, url });
      }
      if (!res.ok) {
        const e = new VietmisHttpError(`HTTP ${res.status} for ${url}`, { status: res.status, url });
        if (isTransient(e) && attempt < retries) {
          lastError = e;
          await sleep(300 * (attempt + 1));
          continue;
        }
        throw e;
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.toLowerCase().includes("text/html")) {
        // Cookie rejected — vietmis returns the login page (200, text/html).
        throw new VietmisAuthError(`login page returned for binary GET ${url} — session invalid`, {
          status: res.status,
          url,
        });
      }

      const bytes = await res.arrayBuffer();
      return Buffer.from(bytes);
    } catch (e) {
      const ve = toVietmisError(e, url);
      if (isTransient(ve) && attempt < retries) {
        lastError = ve;
        await sleep(300 * (attempt + 1));
        continue;
      }
      throw ve;
    }
  }

  throw lastError ?? new VietmisError("network", `binary request failed for ${url}`, { url });
}

/**
 * POST a urlencoded form to a path, returning the HTML/fragment body.
 * Accepts either a pre-encoded string or a field map.
 */
export function httpPostForm(
  ctx: HttpContext,
  path: string,
  form: string | Record<string, string> | URLSearchParams,
): Promise<string> {
  const body =
    typeof form === "string"
      ? form
      : form instanceof URLSearchParams
        ? form.toString()
        : new URLSearchParams(form).toString();
  return requestText(ctx, { method: "POST", path, body });
}
