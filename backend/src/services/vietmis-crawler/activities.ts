/**
 * activities.ts — snapshot "Các hoạt động mới nhất" from the home dashboard.
 *
 * Fetches each tab directly via POST /ajaxh.axd (same endpoint the site uses
 * when clicking tabs). No DOM click/wait timing needed — response is parsed
 * in-browser with DOMParser and returned to Node.
 *
 * XHR pattern (discovered via debug mode):
 *   POST /ajaxh.axd  body: action=activity&t=1   → Đơn thuốc       (prescriptions)
 *   POST /ajaxh.axd  body: action=activity&t=2   → Phiếu CĐ CLS   (diagnostic slips)
 *   POST /ajaxh.axd  body: action=activity&t=3   → Hóa đơn        (invoices)
 *
 * Response: HTML fragment — <ul><li class="item">...</li></ul>
 * Each item: .code  .name  .date  .status
 */

import fs from "fs";
import path from "path";
import type { Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";

const SVC = "activities";
const ACTIVITY_CACHE_FILE = path.join(config.cache.dir, "prescription-activity-cache.json");

export type ActivityItem = {
  code:        string;   // e.g. DT260318003
  patientName: string;   // e.g. NGUYỄN THỊ PHƯƠNG CHI
  patientId:   string;   // e.g. BN260318002
  diagnosis:   string;   // e.g. Gãy mỏm trâm quay tay phải
  date:        string;   // e.g. hôm qua 17:54  |  17/3 18:49
  doctor:      string;   // e.g. Bs. Nguyễn Văn B
};

type ActivityCache = {
  firstCode: string;
  firstDate: string;
  updatedAt: string;
};

// ── Activity cache (JSON file in CACHE_DIR) ───────────────────────────────────

function readActivityCache(): ActivityCache | null {
  try {
    const raw = fs.readFileSync(ACTIVITY_CACHE_FILE, "utf-8");
    return JSON.parse(raw) as ActivityCache;
  } catch {
    return null;
  }
}

function writeActivityCache(first: ActivityItem): void {
  try {
    fs.mkdirSync(path.dirname(ACTIVITY_CACHE_FILE), { recursive: true });
    const cache: ActivityCache = {
      firstCode: first.code,
      firstDate: first.date,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(ACTIVITY_CACHE_FILE, JSON.stringify(cache, null, 2), "utf-8");
  } catch (err) {
    logger.warn(SVC, "Failed to write activity cache", { err: String(err) });
  }
}

// ── Core page-level fetcher (no browser lifecycle) ────────────────────────────

/**
 * Fetch prescription activities from the page already open and authenticated.
 * Does NOT open or close the browser — caller owns the browser context lifecycle.
 */
export async function fetchActivitiesFromPage(page: Page): Promise<ActivityItem[]> {
  return page.evaluate(async () => {
    const g = globalThis as any;
    const res = await g.fetch("/ajaxh.axd", {
      method:  "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body:    "action=activity&t=1",
    });
    if (!res.ok) throw new Error(`ajaxh.axd returned ${res.status}`);
    const html: string = await res.text();
    const doc = new g.DOMParser().parseFromString(html, "text/html");
    const results: any[] = [];
    doc.querySelectorAll("li.item").forEach((li: any) => {
      const code    = li.querySelector(".code")?.textContent?.trim() ?? "";
      const nameEl  = li.querySelector(".name");
      const nameRaw = nameEl?.childNodes[0]?.textContent?.trim() ?? "";
      const match   = nameRaw.match(/^(.+?)\s*\(#(BN\S+)\)$/);
      results.push({
        code,
        patientName: match ? match[1].trim() : nameRaw,
        patientId:   match ? match[2] : "",
        diagnosis:   nameEl?.querySelector("div")?.textContent?.trim().replace(/^-\s*/, "") ?? "",
        date:        li.querySelector(".date")?.textContent?.trim() ?? "",
        doctor:      li.querySelector(".status")?.textContent?.trim() ?? "",
      });
    });
    return results;
  });
}

// ── Change detection ──────────────────────────────────────────────────────────

/**
 * Compare an ALREADY-FETCHED activity feed against the local cache — the
 * browser-free core of the change gate, shared by the Playwright path
 * (checkActivityChanged) and the HTTP path (scheduler/incremental-refresh,
 * which feeds it `VietmisClient.getActivities()`). Both callers hit the same
 * cache file with identical semantics, so switching the 5-min heartbeat from
 * browser to HTTP does NOT reset the change baseline.
 *
 * Returns `changed: true` when the first item's code or date differs from cache.
 * On first run (no cache), always returns `changed: true`. An empty feed is
 * treated as unchanged (no items to compare). Writes the cache only on a change.
 */
export function checkActivityChangedFromItems(
  activities: ActivityItem[],
): { changed: boolean; activities: ActivityItem[] } {
  const first = activities[0];

  if (!first) {
    logger.warn(SVC, "Activity feed returned no items — treating as unchanged");
    return { changed: false, activities };
  }

  const cached = readActivityCache();
  const changed =
    cached === null ||
    cached.firstCode !== first.code ||
    cached.firstDate !== first.date;

  if (changed) {
    writeActivityCache(first);
    logger.info(SVC, "Activity changed", {
      prev: cached ? `${cached.firstCode} / ${cached.firstDate}` : "(none)",
      curr: `${first.code} / ${first.date}`,
    });
  }

  return { changed, activities };
}

/**
 * Browser path: fetch the live activity feed from the open page, then run the
 * shared change-detection core. Kept for the Playwright callers; the 5-min
 * heartbeat now uses checkActivityChangedFromItems directly over HTTP.
 */
export async function checkActivityChanged(
  page: Page,
): Promise<{ changed: boolean; activities: ActivityItem[] }> {
  return checkActivityChangedFromItems(await fetchActivitiesFromPage(page));
}

// ── Standalone fetcher (opens + closes its own browser) ──────────────────────

/**
 * Fetch prescription activities standalone — opens browser, fetches, closes browser.
 * Use for ad-hoc calls. For scheduler use, prefer fetchActivitiesFromPage() with
 * a shared browser context.
 */
export async function fetchPrescriptionActivities(): Promise<ActivityItem[]> {
  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);
  const items   = await fetchActivitiesFromPage(page);
  await closeBrowser();
  return items;
}

