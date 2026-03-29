/**
 * debug.ts — interactive debug session for vietmis.vn
 *
 * Launches a VISIBLE browser, logs every network call underneath the page,
 * pretty-prints all interactive elements after login, then waits 60s of
 * network silence before closing — so you can click around and inspect.
 *
 * Browser console commands (type in DevTools):
 *   crawl.snapshot()   — re-print all buttons / links / inputs for the current page
 *   crawl.url()        — print current URL to terminal
 *   crawl.help()       — list commands
 */

import { chromium, type Page } from "playwright";
import { getLoggedInPage } from "./auth";

const IDLE_TIMEOUT_MS = 600_000; // close after 60s of no network activity

// ── Types ─────────────────────────────────────────────────────────────────────

type SnapshotElement = {
  type: string;
  tag: string;
  id: string;
  text: string;
  href?: string;
  name?: string;
};

// ── Printing helpers (Node side) ──────────────────────────────────────────────

function printDomSnapshot(elements: SnapshotElement[], url?: string): void {
  const label = url ? ` @ ${url}` : "";
  console.log(`\n[debug] ── DOM SNAPSHOT${label} ──────────────────────────────────`);

  const groups: Record<string, SnapshotElement[]> = { BUTTON: [], LINK: [], INPUT: [] };
  for (const el of elements) (groups[el.type] ??= []).push(el);

  for (const [groupName, items] of Object.entries(groups)) {
    if (items.length === 0) continue;
    console.log(`\n[debug]   ${groupName}S (${items.length}):`);
    for (const el of items) {
      const id   = el.id   ? `  #${el.id}`       : "";
      const name = el.name ? `  name=${el.name}`  : "";
      const href = el.href ? `  → ${el.href.slice(0, 90)}` : "";
      console.log(`    <${el.tag}>${id}${name}  "${el.text}"${href}`);
    }
  }
  console.log("");
}

// ── DOM gather script — runs inside the browser ───────────────────────────────
// Written as a plain string so TypeScript doesn't complain about missing dom lib.
// globalThis.document is available at runtime inside Chromium.

const GATHER_DOM_FN = `() => {
  const doc = globalThis.document;
  const results = [];

  doc.querySelectorAll('button, input[type=button], input[type=submit], [role=button], .btn, .button')
    .forEach(el => results.push({
      type: 'BUTTON',
      tag:  el.tagName.toLowerCase(),
      id:   el.id || '',
      text: (el.textContent ?? el.value ?? '').trim().slice(0, 80),
    }));

  doc.querySelectorAll('a[href]').forEach(el => {
    const text = (el.textContent ?? '').trim().slice(0, 80);
    if (text) results.push({ type: 'LINK', tag: 'a', id: el.id || '', text, href: el.href });
  });

  doc.querySelectorAll('input:not([type=hidden]):not([type=button]):not([type=submit]), select, textarea')
    .forEach(el => results.push({
      type: 'INPUT',
      tag:  el.tagName.toLowerCase(),
      id:   el.id || '',
      text: (el.placeholder ?? el.title ?? '').trim(),
      name: el.name || undefined,
    }));

  return results;
}`;

// ── Browser console commands (injected via exposeFunction) ────────────────────

async function setupBrowserCommands(page: Page, resetIdle: () => void): Promise<void> {
  // Node.js callbacks — browser calls these, data flows browser → Node → terminal

  await page.exposeFunction("_crawlSnapshot", (elements: SnapshotElement[], url: string) => {
    resetIdle();
    printDomSnapshot(elements, url);
  });

  await page.exposeFunction("_crawlUrl", (url: string) => {
    console.log(`[debug] current URL: ${url}`);
  });

  await page.exposeFunction("_crawlHelp", () => {
    console.log([
      "\n[debug] browser console commands:",
      "  crawl.snapshot()  — re-print buttons/links/inputs for the current page",
      "  crawl.url()       — print current URL to terminal",
      "  crawl.help()      — show this message",
    ].join("\n"));
  });

  // Inject window.crawl into the page — evaluated in browser context
  // Uses new Function() to avoid TypeScript dom-lib complaints on window/document
  await page.evaluate(new Function(`
    const gatherDOM = ${GATHER_DOM_FN};
    window.crawl = {
      snapshot: () => {
        const elements = gatherDOM();
        _crawlSnapshot(elements, location.href);
        return '[crawl] snapshot sent to terminal (' + elements.length + ' elements)';
      },
      url: () => {
        _crawlUrl(location.href);
        return '[crawl] url sent to terminal';
      },
      help: () => {
        _crawlHelp();
        return '[crawl] help sent to terminal';
      },
    };
    console.info('[crawl] commands ready — type crawl.help() to see them');
  `) as () => void);
}

// ── Main ──────────────────────────────────────────────────────────────────────

export async function crawlerDebug(): Promise<void> {
  // Always headed in debug mode — ignores CRAWLER_HEADLESS env var
  const browser = await chromium.launch({
    headless: false,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36",
    viewport: { width: 1280, height: 800 },
  });

  // ── Idle timer ──────────────────────────────────────────────────────────────

  let idleTimer: ReturnType<typeof setTimeout>;
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(async () => {
      console.log("\n[debug] 60s idle — closing browser.");
      await context.close();
      await browser.close();
    }, IDLE_TIMEOUT_MS);
  };

  // ── Network interception ────────────────────────────────────────────────────

  context.on("request", (req) => {
    resetIdle();
    const method = req.method().padEnd(6);
    const type   = req.resourceType();
    const body   = req.postData() ? `  body: ${req.postData()!.slice(0, 200)}` : "";

    if (type === "document") {
      // Full-page navigation — make it stand out clearly
      const sep = "─".repeat(72);
      console.log(`\n${sep}`);
      console.log(`  PAGE  ${req.method()} ${req.url()}`);
      console.log(`${sep}`);
    } else {
      console.log(`[→ ${method}] [${type.padEnd(10)}] ${req.url()}${body}`);
    }
  });

  context.on("response", async (res) => {
    resetIdle();
    const status   = res.status();
    const ct       = res.headers()["content-type"] ?? "";
    const reqType  = res.request().resourceType();
    // Show body for: JSON/XML by content-type, OR any XHR/fetch call (includes ajaxh.axd HTML fragments)
    const showBody = ct.includes("json") || ct.includes("xml") || reqType === "xhr" || reqType === "fetch";
    const flag     = status >= 400 ? " ⚠" : showBody ? " ✓" : "";
    console.log(`[← ${status}    ] ${res.url()}${flag}`);

    if (showBody) {
      try {
        const body = await res.text();
        const preview = body.length > 600 ? body.slice(0, 600) + "…" : body;
        console.log(`         └─ body: ${preview}`);
      } catch {
        // body already consumed — skip
      }
    }
  });

  // ── Login (automatic — credentials come from config via auth.ts) ────────────

  const page = await getLoggedInPage(context);

  console.log("\n[debug] ── POST-LOGIN ──────────────────────────────────────────");
  console.log(`[debug] URL:   ${page.url()}`);
  console.log(`[debug] Title: ${await page.title()}`);

  // ── Initial DOM snapshot ────────────────────────────────────────────────────

  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const elements = await page.evaluate(new Function(
    `return (${GATHER_DOM_FN})()`
  ) as () => SnapshotElement[]);

  printDomSnapshot(elements, page.url());

  // ── Inject browser console commands ────────────────────────────────────────

  await setupBrowserCommands(page, resetIdle);

  console.log("[debug] ── WAITING (browser stays open, 60s idle timeout) ──────");
  console.log("[debug] Click around — network calls print above.");
  console.log("[debug] In browser DevTools console, type: crawl.help()");

  resetIdle();

  // Block until browser is closed (idle timeout or user closes window)
  await new Promise<void>((resolve) => {
    browser.on("disconnected", () => resolve());
  });

  console.log("[debug] done.");
}
