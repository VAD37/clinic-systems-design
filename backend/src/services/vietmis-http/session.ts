/**
 * session.ts — identity-key (cookie) manager.
 *
 * This is the ONLY place a browser is used, and only for login: a headless
 * Chromium fills the login form once to obtain the `__s__` identity cookie,
 * which is then reused for all HTTP data calls. A valid cookie is normally
 * loaded straight from the persisted session file with NO browser at all;
 * the headless login runs only when the cached cookie is missing or rejected.
 *
 * Pure w.r.t. config and Playwright: both the cache reader and the login
 * function are injected (see index.ts for the production wiring). That keeps
 * this unit-testable without env or a browser.
 */

import { VietmisAuthError } from "./errors";

export interface CookieLike {
  name: string;
  value: string;
  domain: string;
}

/** Harvest cookies from a headless login. The ONLY browser-touching step. */
export type LoginFn = () => Promise<CookieLike[]>;

export interface SessionOptions {
  /** Read persisted cookies without a browser; null if none/invalid. */
  loadCached: () => CookieLike[] | null;
  /** Headless login → fresh cookies (browser used here and nowhere else). */
  login: LoginFn;
  /** Cookie that proves an authenticated session (default "__s__"). */
  identityCookieName?: string;
  /** Domain substring cookies must match to be sent (default "vietmis"). */
  domainFilter?: string;
}

/** Build a `Cookie:` header from a cookie list, filtered to the target domain. */
export function serializeCookies(cookies: CookieLike[], domainFilter = "vietmis"): string {
  return cookies
    .filter((c) => c.domain.includes(domainFilter))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

export class VietmisSession {
  private header = "";

  constructor(private readonly opts: SessionOptions) {}

  private get identityName(): string {
    return this.opts.identityCookieName ?? "__s__";
  }

  /** Current cookie header ("" until ensure()/refresh() has run). */
  cookieHeader(): string {
    return this.header;
  }

  /**
   * Return a usable cookie header, loading from cache first and only doing a
   * headless login if the cache has no identity key.
   */
  async ensure(): Promise<string> {
    if (this.header) return this.header;

    const cached = this.opts.loadCached();
    if (cached && cached.some((c) => c.name === this.identityName)) {
      const header = serializeCookies(cached, this.opts.domainFilter);
      if (header) {
        this.header = header;
        return header;
      }
    }
    return this.refresh();
  }

  /**
   * Force a fresh headless login and rebuild the cookie header.
   * Call this after a VietmisAuthError to recover from an expired cookie.
   */
  async refresh(): Promise<string> {
    const cookies = await this.opts.login();
    const header = serializeCookies(cookies, this.opts.domainFilter);
    if (!header || !cookies.some((c) => c.name === this.identityName)) {
      throw new VietmisAuthError("headless login returned no identity cookie");
    }
    this.header = header;
    return header;
  }
}
