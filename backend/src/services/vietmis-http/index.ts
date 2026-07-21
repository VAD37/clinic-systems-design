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

import { readFileSync } from "node:fs";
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

import { VietmisSession, type CookieLike } from "./session";
import type { HttpContext } from "./http-client";
import { fetchActivities, type ActivityTab } from "./activity";
import { fetchPatientProfile, type PatientListDates } from "./patient";
import {
  fetchPrescriptionDetail,
  fetchPrescriptionListFirstPage,
  fetchPrescriptionListNextPage,
} from "./prescription";
import { VietmisAuthError, toResult, type Result } from "./errors";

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

/** Headless login → cookies. The ONLY browser use in this library. */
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

// ── Facade ────────────────────────────────────────────────────────────────────

export interface VietmisClientOptions {
  timeoutMs?: number;
  retries?: number;
}

export interface CollectListOptions {
  maxPages?: number;
  maxRows?: number;
}

export class VietmisClient {
  private readonly session: VietmisSession;

  constructor(
    private readonly opts: VietmisClientOptions = {},
    session?: VietmisSession,
  ) {
    this.session =
      session ?? new VietmisSession({ loadCached: loadCachedCookies, login: headlessLogin });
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
   * Collect prescription-list rows across pages via HTTP viewstate pagination.
   * Newest-first (site default); dedupes by prescription code. Bounded by
   * maxPages (default 10) and optional maxRows.
   */
  collectPrescriptionList(opts: CollectListOptions = {}): Promise<CrawlerPrescriptionListRow[]> {
    const maxPages = opts.maxPages ?? 10;
    return this.withReauth(async (ctx) => {
      const seen = new Map<string, CrawlerPrescriptionListRow>();
      let page = await fetchPrescriptionListFirstPage(ctx);
      for (let p = 1; p <= maxPages; p++) {
        if (p > 1) page = await fetchPrescriptionListNextPage(ctx, page, p);
        if (page.rows.length === 0) break;
        for (const r of page.rows) {
          if (!seen.has(r.prescriptionCode)) seen.set(r.prescriptionCode, r);
        }
        if (opts.maxRows && seen.size >= opts.maxRows) break;
      }
      return Array.from(seen.values());
    });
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
  looksLikeLoginHtml,
  DEFAULT_USER_AGENT,
} from "./http-client";
export { fetchActivities, parseActivityHtml, type ActivityTab } from "./activity";
export { fetchPatientProfile, toSchemaProfile, type PatientListDates } from "./patient";
export {
  fetchPrescriptionDetail,
  toTypedPrescDetail,
  parsePrescriptionListHtml,
  fetchPrescriptionListFirstPage,
  fetchPrescriptionListNextPage,
  type PrescriptionListPage,
  PRESC_LIST_PATH,
} from "./prescription";
