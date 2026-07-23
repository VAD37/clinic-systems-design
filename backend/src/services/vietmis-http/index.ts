/**
 * index.ts — VietmisClient facade.
 *
 * Ties the pieces together into a type-safe, browser-free API:
 *   headless login (once, for the __s__ identity key) → typed HTTP data calls.
 *
 * Two surfaces per operation:
 *   - throwing:   getPatientProfile(code)      → Promise<T>            (throws VietmisError)
 *   - throw-free: getPatientProfileSafe(code)  → Promise<Result<T>>   (never throws)
 *
 * On an auth failure (expired cookie → login page), the client re-runs the
 * headless login exactly once and retries the call. All other failures surface
 * as typed VietmisErrors.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { getBrowserContext, closeBrowser } from "../vietmis-crawler/browser";
import { getLoggedInPage } from "../vietmis-crawler/auth";
import type { ActivityItem } from "../vietmis-crawler/activities";
import type {
  CrawlerPatientProfile,
  CrawlerPrescriptionDetail,
  CrawlerPrescriptionListRow,
} from "../../shared/schema";

import { VietmisSession, serializeCookies, type CookieLike } from "./session";
import { httpPostForm, httpGetBinary, type HttpContext } from "./http-client";
import { httpLogin } from "./http-login";
import { fetchActivities, type ActivityTab } from "./activity";
import { fetchPatientProfile, type PatientListDates } from "./patient";
import {
  fetchPrescriptionDetail,
  fetchPrescriptionListFirstPage,
  fetchPrescriptionListAllDatesFirstPage,
  fetchPrescriptionListNextPage,
} from "./prescription";
import { VietmisAuthError, VietmisError, toResult, type Result } from "./errors";

const SVC = "vietmis-http";

// ── Production wiring: cache reader + headless login ──────────────────────────

/** Read persisted cookies from the session file — NO browser. */
function loadCachedCookies(): CookieLike[] | null {
  try {
    const raw = readFileSync(resolve(config.vietmis.sessionFile), "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    // Trust only well-formed cookie records; ignore anything malformed.
    return parsed.filter(
      (c): c is CookieLike =>
        typeof c === "object" &&
        c !== null &&
        typeof (c as CookieLike).name === "string" &&
        typeof (c as CookieLike).value === "string" &&
        typeof (c as CookieLike).domain === "string",
    );
  } catch {
    return null;
  }
}

/** Persist cookies to the session file so other processes reuse them (no re-login). */
function persistCookies(cookies: CookieLike[]): void {
  try {
    // path:"/" keeps the file loadable by both this lib and vietmis-crawler/auth.ts.
    const enriched = cookies.map((c) => ({ ...c, path: "/" }));
    writeFileSync(resolve(config.vietmis.sessionFile), JSON.stringify(enriched, null, 2), "utf-8");
  } catch (e) {
    logger.warn(SVC, `failed to persist session file: ${String(e)}`);
  }
}

/** Headless-browser login → cookies. Fallback only (browser used here). */
async function headlessLogin(): Promise<CookieLike[]> {
  const context = await getBrowserContext();
  try {
    await getLoggedInPage(context); // fills the login form + persists the session file
    const cookies = await context.cookies();
    return cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain }));
  } finally {
    await closeBrowser();
  }
}

/**
 * Default login: pure HTTP (no browser). Falls back to the headless browser
 * only if the HTTP form replay fails (e.g. the login markup changed), so the
 * client keeps working even then — just without the RAM win for that login.
 */
async function defaultLogin(): Promise<CookieLike[]> {
  try {
    const cookies = await httpLogin({
      baseUrl: config.vietmis.baseUrl,
      username: config.vietmis.username(),
      password: config.vietmis.password(),
    });
    persistCookies(cookies);
    logger.info(SVC, "logged in via HTTP (no browser)");
    return cookies;
  } catch (e) {
    logger.warn(
      SVC,
      `HTTP login failed (${e instanceof Error ? e.message : String(e)}); falling back to headless browser`,
    );
    return headlessLogin();
  }
}

// ── Facade ────────────────────────────────────────────────────────────────────

export interface VietmisClientOptions {
  timeoutMs?: number;
  retries?: number;
}

export interface CollectListOptions {
  maxPages?: number;
  maxRows?: number;
  /** Crawl the FULL history (wide date search + max page size) instead of the
   *  server's default ~5-day window. Off by default — the 5-min incremental
   *  refresh wants the recent window + its early-stop. */
  allDates?: boolean;
}

/** Options for scanPrescriptionListPages. */
export interface ScanListOptions {
  maxPages?: number;
  /** See CollectListOptions.allDates. */
  allDates?: boolean;
}

export class VietmisClient {
  private readonly session: VietmisSession;

  constructor(
    private readonly opts: VietmisClientOptions = {},
    session?: VietmisSession,
  ) {
    this.session =
      session ?? new VietmisSession({ loadCached: loadCachedCookies, login: defaultLogin });
  }

  /**
   * Is the currently-cached identity cookie still valid? Cheap authed probe
   * (one activity POST) — does NOT trigger a login. Returns false when there is
   * no cached cookie or the site serves the login page.
   */
  async checkAuth(): Promise<boolean> {
    const cookieHeader = this.session.cookieHeader() || serializeCookies(loadCachedCookies() ?? []);
    if (!cookieHeader) return false;
    const ctx: HttpContext = { baseUrl: config.vietmis.baseUrl, cookieHeader, retries: 0 };
    try {
      await httpPostForm(ctx, "/ajaxh.axd", "action=activity&t=1");
      return true;
    } catch (e) {
      if (e instanceof VietmisError && e.kind === "auth") return false;
      throw e; // network/timeout/etc. are not a definitive "invalid"
    }
  }

  private async context(): Promise<HttpContext> {
    return {
      baseUrl: config.vietmis.baseUrl,
      cookieHeader: await this.session.ensure(),
      timeoutMs: this.opts.timeoutMs,
      retries: this.opts.retries,
    };
  }

  /** Run an operation; on auth failure, re-login headless once and retry. */
  private async withReauth<T>(op: (ctx: HttpContext) => Promise<T>): Promise<T> {
    try {
      return await op(await this.context());
    } catch (e) {
      if (e instanceof VietmisAuthError) {
        logger.warn(SVC, "session rejected — re-running headless login and retrying once");
        await this.session.refresh();
        return op(await this.context());
      }
      throw e;
    }
  }

  // ── Throwing API ────────────────────────────────────────────────────────────

  getActivities(tab: ActivityTab = 1): Promise<ActivityItem[]> {
    return this.withReauth((ctx) => fetchActivities(ctx, tab));
  }

  getPatientProfile(code: string, dates: PatientListDates = {}): Promise<CrawlerPatientProfile> {
    return this.withReauth((ctx) => fetchPatientProfile(ctx, code, dates));
  }

  getPrescriptionDetail(code: string): Promise<CrawlerPrescriptionDetail> {
    return this.withReauth((ctx) => fetchPrescriptionDetail(ctx, code));
  }

  /**
   * GET a patient asset (profile image / attached file) as raw bytes over the
   * authenticated session — browser-free, re-authenticating once on cookie
   * expiry. `urlOrPath` may be an absolute URL (image URLs are) or a
   * site-relative download path (attachment paths are).
   */
  fetchAsset(urlOrPath: string): Promise<Buffer> {
    return this.withReauth((ctx) => httpGetBinary(ctx, urlOrPath));
  }

  /**
   * Collect prescription-list rows across pages via HTTP viewstate pagination.
   * Newest-first (site default); dedupes by prescription code. Bounded by
   * maxPages (default 10) and optional maxRows.
   */
  collectPrescriptionList(opts: CollectListOptions = {}): Promise<CrawlerPrescriptionListRow[]> {
    const maxPages = opts.maxPages ?? 10;
    return this.withReauth(async (ctx) => {
      const seen = new Map<string, CrawlerPrescriptionListRow>();
      let page = opts.allDates
        ? await fetchPrescriptionListAllDatesFirstPage(ctx)
        : await fetchPrescriptionListFirstPage(ctx);
      for (let p = 1; p <= maxPages; p++) {
        if (p > 1) page = await fetchPrescriptionListNextPage(ctx, page, p);
        if (page.rows.length === 0) break;
        const before = seen.size;
        for (const r of page.rows) {
          if (!seen.has(r.prescriptionCode)) seen.set(r.prescriptionCode, r);
        }
        // End-of-list guard: past the last page the site re-serves the last page
        // (never an empty one), so a page that adds nothing new means we're done.
        if (seen.size === before) break;
        if (opts.maxRows && seen.size >= opts.maxRows) break;
      }
      return Array.from(seen.values());
    });
  }

  /**
   * Scan prescription-list pages newest-first, invoking `onPage(rows, pageNum)`
   * for each page in the site's default order. `onPage` returns `true` to stop
   * paginating early (e.g. the page is fully known in the DB) — this is how the
   * 5-min incremental refresh replicates the browser's per-page early-stop while
   * running its side-effecting sync inline.
   *
   * Unlike collectPrescriptionList this does NOT wrap the loop in withReauth:
   * `onPage` runs side effects, and a whole-op retry would double-fire them.
   * Callers therefore run a data method first (getActivities in the refresh)
   * which validates/re-auths the session; here a login page mid-scan throws
   * VietmisAuthError and fails the run — matching the browser path, never a
   * silent empty result. Bounded by maxPages (default 10).
   */
  async scanPrescriptionListPages(
    onPage: (rows: CrawlerPrescriptionListRow[], pageNum: number) => Promise<boolean>,
    opts: ScanListOptions = {},
  ): Promise<void> {
    const maxPages = opts.maxPages ?? 10;
    const ctx = await this.context();
    let page = opts.allDates
      ? await fetchPrescriptionListAllDatesFirstPage(ctx)
      : await fetchPrescriptionListFirstPage(ctx);
    // Track seen codes so we can stop when a page adds nothing new. Past the last
    // page the site clamps and re-serves the last page forever (never empty), so
    // without this an all-dates drain (onPage always false) would loop to maxPages.
    const seenCodes = new Set<string>();
    for (let p = 1; p <= maxPages; p++) {
      if (p > 1) page = await fetchPrescriptionListNextPage(ctx, page, p);
      if (page.rows.length === 0) break;
      const before = seenCodes.size;
      for (const r of page.rows) seenCodes.add(r.prescriptionCode);
      if (p > 1 && seenCodes.size === before) break; // clamp / end-of-list
      const stop = await onPage(page.rows, p);
      if (stop) break;
    }
  }

  // ── Throw-free API (Result<T>) ───────────────────────────────────────────────

  getActivitiesSafe(tab: ActivityTab = 1): Promise<Result<ActivityItem[]>> {
    return toResult(() => this.getActivities(tab));
  }
  getPatientProfileSafe(
    code: string,
    dates: PatientListDates = {},
  ): Promise<Result<CrawlerPatientProfile>> {
    return toResult(() => this.getPatientProfile(code, dates));
  }
  getPrescriptionDetailSafe(code: string): Promise<Result<CrawlerPrescriptionDetail>> {
    return toResult(() => this.getPrescriptionDetail(code));
  }
  collectPrescriptionListSafe(
    opts: CollectListOptions = {},
  ): Promise<Result<CrawlerPrescriptionListRow[]>> {
    return toResult(() => this.collectPrescriptionList(opts));
  }
}

/** Construct a client with the default production wiring. */
export function createVietmisClient(opts: VietmisClientOptions = {}): VietmisClient {
  return new VietmisClient(opts);
}

// ── Re-exports ────────────────────────────────────────────────────────────────

export * from "./errors";
export { VietmisSession, serializeCookies, type CookieLike, type LoginFn } from "./session";
export {
  type HttpContext,
  httpGetHtml,
  httpPostForm,
  httpGetBinary,
  looksLikeLoginHtml,
  DEFAULT_USER_AGENT,
} from "./http-client";
export {
  httpLogin,
  parseLoginForm,
  DEFAULT_LOGIN_PATH,
  type HttpLoginConfig,
  type LoginForm,
} from "./http-login";
export { fetchActivities, parseActivityHtml, type ActivityTab } from "./activity";
export { fetchPatientProfile, toSchemaProfile, type PatientListDates } from "./patient";
export {
  fetchPrescriptionDetail,
  toTypedPrescDetail,
  parsePrescriptionListHtml,
  serializeListForm,
  fetchPrescriptionListFirstPage,
  fetchPrescriptionListAllDatesFirstPage,
  fetchPrescriptionListNextPage,
  type PrescriptionListPage,
  PRESC_LIST_PATH,
} from "./prescription";
