/**
 * @ai-generated
 * Author intent: explore vietmis.vn site structure by discovering stable URLs
 * from the sidebar menu (hover → click → capture iframe src), then navigating
 * each page directly to extract table columns, action URLs, and XHR endpoints.
 *
 * Run: npm run crawler -- --action=scout
 *
 * Key discovery: the site uses an iframe (#dm_ifrm_main) for content.
 * Menu items are li.menu_i inside ul.main-menu with CSS hover dropdowns.
 * No onclick/href on menu items — navigation is handled by JS event delegation.
 * All page.evaluate calls use `new Function(...)` to avoid esbuild __name injection.
 */

import fs   from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import type { Page, Request as PwRequest } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser.js";
import { getLoggedInPage }                 from "./auth.js";
import { config }                          from "../../shared/config.js";

// ── Output paths ────────────────────────────────────────────────────────────

const __filename     = fileURLToPath(import.meta.url);
const REPO_ROOT      = path.resolve(path.dirname(__filename), "../../../..");
const DOCS_AGENTS    = path.join(REPO_ROOT, "docs", "agents");
const DATE_STR       = new Date().toISOString().slice(0, 10);
const SCREENSHOT_DIR = path.join(DOCS_AGENTS, "screenshots", DATE_STR);
const FINDINGS_PATH  = path.join(DOCS_AGENTS, "vietmis-site-findings.md");

// ── Types ────────────────────────────────────────────────────────────────────

interface MenuItem {
  group:    string;
  item:     string;
  url:      string;   // iframe path, e.g. /_a1_1-117_14-patient_2-1.html
}

interface PageAction {
  tag:     string;
  text:    string;
  href:    string;
  onclick: string;
  method:  string;
}

interface XhrCall {
  method:      string;
  url:         string;
  body:        string;
  contentType: string;
}

interface PageFindings {
  group:        string;
  name:         string;
  url:          string;
  screenshot:   string;
  headings:     string[];
  tableHeaders: string[][];
  actions:      PageAction[];
  xhrCalls:     XhrCall[];
  error?:       string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function screenshotPage(page: Page, name: string): Promise<string> {
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true });
  const filename = `${name.replace(/[^a-z0-9-]/gi, "_")}.png`;
  const fullPath = path.join(SCREENSHOT_DIR, filename);
  await page.screenshot({ path: fullPath, fullPage: false });
  return path.relative(DOCS_AGENTS, fullPath).replace(/\\/g, "/");
}

// ── Step 1: Discover menu URLs via hover+click ───────────────────────────────

async function discoverMenuUrls(page: Page): Promise<MenuItem[]> {
  // Get menu structure
  const menuGroups: Array<{
    group: string;
    nthChild: number;
    subItems: Array<{ text: string; nthChild: number }>;
  }> = await page.evaluate(new Function(`
    var results = [];
    var groups = document.querySelectorAll("ul.main-menu > li.menu_i");
    for (var g = 0; g < groups.length; g++) {
      var group = groups[g];
      var label = "";
      var divEl = group.querySelector(":scope > div");
      if (divEl) label = divEl.textContent.trim();

      var subItems = [];
      var lis = group.querySelectorAll(":scope > ul > li");
      for (var i = 0; i < lis.length; i++) {
        var li = lis[i];
        var text = li.textContent.trim().replace(/\\s+/g, " ");
        var isSep = li.classList.contains("hr") || !text;
        if (isSep) continue;
        subItems.push({ text: text, nthChild: i + 1 });
      }
      results.push({ group: label, nthChild: g + 1, subItems: subItems });
    }
    return results;
  `) as () => any);

  const getIframeSrc = new Function(`
    var iframe = document.querySelector("#dm_ifrm_main");
    return iframe ? iframe.src : "";
  `);

  const results: MenuItem[] = [];

  for (const group of menuGroups) {
    if (group.subItems.length === 0) {
      // Dashboard — no sub-items, click the group itself
      try {
        const sel = `ul.main-menu > li.menu_i:nth-child(${group.nthChild})`;
        await page.click(sel, { timeout: 3000 });
        await page.waitForTimeout(1500);
        const src = await page.evaluate(getIframeSrc as () => any);
        if (src) {
          const urlPath = new URL(src).pathname;
          results.push({ group: group.group, item: "(main)", url: urlPath });
          console.log(`[scout]   ${group.group} → ${urlPath}`);
        }
      } catch {
        console.log(`[scout]   ${group.group} → (click failed, skipping)`);
      }
      continue;
    }

    for (const sub of group.subItems) {
      try {
        const groupSel = `ul.main-menu > li.menu_i:nth-child(${group.nthChild})`;
        await page.hover(groupSel, { timeout: 3000 });
        await page.waitForTimeout(400);

        const subSel = `${groupSel} > ul > li:nth-child(${sub.nthChild})`;
        await page.click(subSel, { timeout: 3000, force: true });
        await page.waitForTimeout(1500);

        const src = await page.evaluate(getIframeSrc as () => any);
        if (src) {
          const urlPath = new URL(src).pathname;
          results.push({ group: group.group, item: sub.text, url: urlPath });
          console.log(`[scout]   ${group.group} > ${sub.text} → ${urlPath}`);
        }
      } catch {
        console.log(`[scout]   ${group.group} > ${sub.text} → (failed)`);
      }
    }
  }

  return results;
}

// ── Step 2: Explore a page by navigating directly to its URL ─────────────────

async function explorePage(
  page: Page,
  menuItem: MenuItem,
  screenshotIdx: number,
): Promise<PageFindings> {
  const findings: PageFindings = {
    group:        menuItem.group,
    name:         menuItem.item,
    url:          menuItem.url,
    screenshot:   "",
    headings:     [],
    tableHeaders: [],
    actions:      [],
    xhrCalls:     [],
  };

  try {
    // Set up XHR interceptor
    const xhrCalls: XhrCall[] = [];
    const xhrHandler = (req: PwRequest) => {
      const type = req.resourceType();
      if (type !== "xhr" && type !== "fetch") return;
      try {
        const urlObj = new URL(req.url());
        xhrCalls.push({
          method:      req.method(),
          url:         urlObj.pathname + urlObj.search,
          body:        req.postData()?.slice(0, 300) ?? "",
          contentType: req.headers()["content-type"] ?? "",
        });
      } catch { /* skip malformed URLs */ }
    };

    page.on("request", xhrHandler);

    const fullUrl = `${config.vietmis.baseUrl}${menuItem.url}`;
    await page.goto(fullUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForTimeout(2_000);

    page.removeListener("request", xhrHandler);
    findings.xhrCalls = xhrCalls;

    // Extract page structure
    const structure = await page.evaluate(new Function(`
      var text = function(el) { return (el.textContent || "").trim().replace(/\\s+/g, " "); };

      var headings = Array.from(document.querySelectorAll("h1,h2,h3,h4,.panel-title,.box-title,.a_title"))
        .map(text).filter(Boolean).slice(0, 20);

      var tableHeaders = Array.from(document.querySelectorAll("table"))
        .slice(0, 5)
        .map(function(table) {
          return Array.from(table.querySelectorAll("th,thead td")).map(text).filter(Boolean);
        })
        .filter(function(h) { return h.length > 0; });

      return { headings: headings, tableHeaders: tableHeaders };
    `) as () => any);

    findings.headings     = structure.headings;
    findings.tableHeaders = structure.tableHeaders;

    // Extract actions (links, buttons, forms)
    findings.actions = await page.evaluate(new Function(`
      var results = [];
      var text = function(el) { return (el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 80); };

      Array.from(document.querySelectorAll("a[href]")).forEach(function(el) {
        var t = text(el);
        if (!t) return;
        results.push({
          tag: "a", text: t,
          href: el.getAttribute("href") || "",
          onclick: el.getAttribute("onclick") || "",
          method: el.getAttribute("onclick") ? "JS" : "GET",
        });
      });

      Array.from(document.querySelectorAll("button, input[type=button], input[type=submit]")).forEach(function(el) {
        var t = text(el) || el.value || "";
        if (!t) return;
        results.push({
          tag: el.tagName.toLowerCase(), text: t,
          href: "",
          onclick: (el.getAttribute("onclick") || "").slice(0, 120),
          method: "JS",
        });
      });

      Array.from(document.querySelectorAll("form[action]")).forEach(function(el) {
        results.push({
          tag: "form",
          text: "[form] " + (el.getAttribute("name") || el.getAttribute("id") || ""),
          href: el.getAttribute("action") || "",
          onclick: "",
          method: (el.getAttribute("method") || "GET").toUpperCase(),
        });
      });

      // Dedupe
      var seen = {};
      return results.filter(function(r) {
        var key = r.tag + "|" + r.href + "|" + r.text;
        if (seen[key]) return false;
        seen[key] = true;
        return true;
      });
    `) as () => any);

    const ssName = `${String(screenshotIdx).padStart(2, "0")}-${menuItem.group}-${menuItem.item}`;
    findings.screenshot = await screenshotPage(page, ssName);
  } catch (err: unknown) {
    findings.error = (err as Error).message;
    console.warn(`[scout]   ERROR: ${findings.error}`);
  }

  return findings;
}

// ── Step 3: Write findings ───────────────────────────────────────────────────

async function writeFindings(
  menuItems: MenuItem[],
  pages: PageFindings[],
): Promise<void> {
  await fs.mkdir(DOCS_AGENTS, { recursive: true });

  const lines: string[] = [
    "# Vietmis Site Structure — Scout Findings",
    `Date: ${new Date().toISOString().slice(0, 16).replace("T", " ")} (UTC)`,
    `Target: ${config.vietmis.baseUrl}`,
    "",
    "> Site uses iframe (#dm_ifrm_main) for content. All URLs below are iframe paths",
    "> that can also be loaded directly as standalone pages.",
    "",
    "---",
    "",
  ];

  // Site map
  lines.push("## Complete Site Map", "");
  lines.push("| Group | Item | URL |");
  lines.push("|-------|------|-----|");
  for (const m of menuItems) {
    lines.push(`| ${m.group} | ${m.item} | \`${m.url}\` |`);
  }
  lines.push("");

  // Per-page details (only explored pages)
  for (const p of pages) {
    lines.push(`## ${p.group} > ${p.name}`, "");
    lines.push(`**URL**: \`${p.url}\``);
    if (p.error) lines.push(`**ERROR**: ${p.error}`);
    if (p.screenshot) lines.push(`**Screenshot**: \`${p.screenshot}\``);
    lines.push("");

    if (p.headings.length > 0) {
      lines.push("### Headings");
      p.headings.forEach((h) => lines.push(`- ${h}`));
      lines.push("");
    }

    if (p.tableHeaders.length > 0) {
      lines.push("### Table Columns");
      p.tableHeaders.forEach((headers, i) => {
        lines.push(`**Table ${i + 1}**: ${headers.join(" | ")}`);
      });
      lines.push("");
    }

    const urlActions = p.actions.filter((a) => a.href && a.href !== "#");
    if (urlActions.length > 0) {
      lines.push("### Actions with URLs");
      lines.push("| Type | Method | Text | URL/Action |");
      lines.push("|------|--------|------|------------|");
      for (const a of urlActions.slice(0, 30)) {
        lines.push(`| \`${a.tag}\` | ${a.method} | ${a.text.slice(0, 40)} | \`${a.href}\` |`);
      }
      lines.push("");
    }

    const jsActions = p.actions.filter((a) => a.onclick && !a.href);
    if (jsActions.length > 0) {
      lines.push("### JS-triggered Actions");
      lines.push("| Type | Text | onclick |");
      lines.push("|------|------|---------|");
      for (const a of jsActions.slice(0, 20)) {
        lines.push(`| \`${a.tag}\` | ${a.text.slice(0, 40)} | \`${a.onclick.slice(0, 80)}\` |`);
      }
      lines.push("");
    }

    if (p.xhrCalls.length > 0) {
      lines.push("### XHR Calls During Load");
      lines.push("| Method | URL | Body |");
      lines.push("|--------|-----|------|");
      for (const x of p.xhrCalls) {
        lines.push(`| ${x.method} | \`${x.url}\` | \`${x.body.slice(0, 80)}\` |`);
      }
      lines.push("");
    }

    lines.push("---", "");
  }

  // Aggregate XHR catalog
  const allXhr = pages.flatMap((p) => p.xhrCalls);
  if (allXhr.length > 0) {
    lines.push("## XHR Endpoint Catalog (all pages)", "");
    lines.push("| Method | URL | Body (sample) |");
    lines.push("|--------|-----|---------------|");
    const seen = new Set<string>();
    for (const x of allXhr) {
      const key = `${x.method} ${x.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(`| ${x.method} | \`${x.url}\` | \`${x.body.slice(0, 100)}\` |`);
    }
    lines.push("");
  }

  await fs.writeFile(FINDINGS_PATH, lines.join("\n"), "utf-8");
  console.log(`[scout] findings written to: ${FINDINGS_PATH}`);
}

// ── Main ─────────────────────────────────────────────────────────────────────

/** Pages to explore in detail (the rest are just mapped in the site map). */
const EXPLORE_GROUPS = new Set([
  "Bệnh nhân",
  "Lịch hẹn",
  "Khám bệnh",
  "Báo cáo",
]);

export async function crawlerScout(): Promise<void> {
  console.log("[scout] starting URL/endpoint discovery...");

  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  // Step 1: Discover all menu URLs
  console.log("[scout] discovering menu URLs (hover+click)...");
  const menuItems = await discoverMenuUrls(page);
  console.log(`[scout] discovered ${menuItems.length} menu items\n`);

  // Step 2: Explore key pages in detail
  const toExplore = menuItems.filter((m) => EXPLORE_GROUPS.has(m.group));
  console.log(`[scout] exploring ${toExplore.length} key pages in detail...\n`);

  const pages: PageFindings[] = [];
  for (let i = 0; i < toExplore.length; i++) {
    const item = toExplore[i];
    console.log(`[scout] (${i + 1}/${toExplore.length}) ${item.group} > ${item.item}`);
    const findings = await explorePage(page, item, i + 1);
    pages.push(findings);
    console.log(`[scout]   ${findings.actions.length} actions, ${findings.xhrCalls.length} XHR, ${findings.tableHeaders.length} tables`);
  }

  await closeBrowser();

  // Step 3: Write findings
  await writeFindings(menuItems, pages);

  const errored = pages.filter((r) => r.error);
  console.log(`\n[scout] Done. ${menuItems.length} URLs mapped, ${pages.length} pages explored, ${errored.length} errors.`);
  if (errored.length > 0) {
    console.log("[scout] Pages with errors:");
    errored.forEach((r) => console.log(`  - ${r.group} > ${r.name}: ${r.error}`));
  }
  console.log(`[scout] findings: ${FINDINGS_PATH}`);
}
