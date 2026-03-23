/**
 * xhr-map.ts — automated deep XHR/fetch discovery across ALL vietmis pages
 *
 * Visits every page in the site map, intercepts all network traffic,
 * clicks tabs/pagination/buttons to trigger hidden APIs, and writes
 * a comprehensive endpoint map.
 *
 * Run: npm run crawler -- --action=xhr-map
 * Output: docs/agents/vietmis-xhr-map.md
 */

import fs   from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import type { Page, Request as PwRequest, Response as PwResponse } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser.js";
import { getLoggedInPage }                 from "./auth.js";
import { config }                          from "../../shared/config.js";

const __filename    = fileURLToPath(import.meta.url);
const REPO_ROOT     = path.resolve(path.dirname(__filename), "../../../..");
const DOCS_AGENTS   = path.join(REPO_ROOT, "docs", "agents");
const OUTPUT_PATH   = path.join(DOCS_AGENTS, "vietmis-xhr-map.md");
const BASE          = config.vietmis.baseUrl;

// ── Site map — all known pages from scout ─────────────────────────────────────

const SITE_MAP: Array<{ group: string; name: string; url: string }> = [
  // Bệnh nhân
  { group: "Bệnh nhân", name: "Danh sách bệnh nhân", url: "/_a1_1-117_14-patient_2-1.html" },
  { group: "Bệnh nhân", name: "Quản lý file", url: "/_a1_1-117_14-files_2-1.html" },
  { group: "Bệnh nhân", name: "Giấy giới thiệu", url: "/_a1_1-117_14-PTrans_2-1.html" },
  { group: "Bệnh nhân", name: "Hẹn tái khám", url: "/_a1_1-117_14-cal_2-1.html" },
  // Lịch hẹn
  { group: "Lịch hẹn", name: "Quản lý lịch hẹn", url: "/_a1_1-117_14-apm_2-1.html" },
  { group: "Lịch hẹn", name: "Lịch hẹn hôm nay", url: "/_a1_1-117_14-patienttoday_2-1.html" },
  { group: "Lịch hẹn", name: "Block lịch hẹn", url: "/_a1_1-117_14-apblock_2-1.html" },
  { group: "Lịch hẹn", name: "Nơi phẩu thuật", url: "/_a1_1-117_14-src1_2-1.html" },
  { group: "Lịch hẹn", name: "BS chỉ định", url: "/_a1_1-117_14-src2_2-1.html" },
  // Khám bệnh
  { group: "Khám bệnh", name: "Đơn thuốc", url: "/_a1_1-117_14-presc_2-1.html" },
  { group: "Khám bệnh", name: "Phiếu chỉ định CLS", url: "/_a1_1-117_14-pcd_2-1.html" },
  { group: "Khám bệnh", name: "Phiếu phẫu thuật", url: "/_a1_1-117_14-ppt_2-1.html" },
  // Thu Chi
  { group: "Thu Chi", name: "Hóa đơn", url: "/_a1_1-117_14-bills_2-1.html" },
  { group: "Thu Chi", name: "Phiếu thu", url: "/_a1_1-117_14-rvoucher_2-1.html" },
  { group: "Thu Chi", name: "Phiếu chi", url: "/_a1_1-117_14-pvoucher_2-1.html" },
  { group: "Thu Chi", name: "Sổ quỹ", url: "/_a1_1-117_14-ledger_2-1.html" },
  // Thuốc
  { group: "Thuốc", name: "Thuốc - Vật tư", url: "/_a1_1-117_14-drugadm_2-1.html" },
  { group: "Thuốc", name: "Nhập kho", url: "/_a1_1-117_14-wi_2-1.html" },
  { group: "Thuốc", name: "Tình trạng lô thuốc", url: "/_a1_1-117_14-dblock_2-1.html" },
  // Báo cáo
  { group: "Báo cáo", name: "Số liệu thu chi", url: "/_a1_1-117_14-statistic_6-1_2-1.html" },
  { group: "Báo cáo", name: "Khoản mục thu chi", url: "/_a1_1-117_14-statistic_6-2_2-1.html" },
  { group: "Báo cáo", name: "Công nợ Khách hàng", url: "/_a1_1-117_14-congno_2-1.html" },
  { group: "Báo cáo", name: "Công nợ Nhà cung cấp", url: "/_a1_1-117_14-congnoncc_2-1.html" },
  { group: "Báo cáo", name: "Thống kê thuốc - vật tư", url: "/_a1_1-117_14-druglist01_2-1.html" },
  { group: "Báo cáo", name: "Thống kê Dịch vụ", url: "/_a1_1-117_14-srvlist01_2-1.html" },
  { group: "Báo cáo", name: "Thống kê Chỉ định CLS", url: "/_a1_1-117_14-statistic_6-54_2-1.html" },
  { group: "Báo cáo", name: "Nhập-Xuất-Tồn Thuốc", url: "/_a1_1-117_14-statistic_6-56_2-1.html" },
  { group: "Báo cáo", name: "Danh sách BN khám", url: "/_a1_1-117_14-plist01_2-1.html" },
  // Cài đặt
  { group: "Cài đặt", name: "Cài đặt chung", url: "/_a1_1-113_14-office_4-1_2-1.html" },
  { group: "Cài đặt", name: "Tài khoản đăng nhập", url: "/_a1_1-117_14-account_2-1.html" },
  { group: "Cài đặt", name: "Nhóm người dùng", url: "/_a1_1-117_14-groupadm_2-1.html" },
  { group: "Cài đặt", name: "Gợi ý mẫu", url: "/_a1_1-117_14-tips_2-1.html" },
  { group: "Cài đặt", name: "Đơn thuốc mẫu", url: "/_a1_1-117_14-presctmp_2-1.html" },
  { group: "Cài đặt", name: "Danh mục", url: "/_a1_1-117_14-cat_2-1.html" },
  { group: "Cài đặt", name: "Dịch vụ", url: "/_a1_1-117_14-serviceadm_2-1.html" },
  { group: "Cài đặt", name: "Chỉ định CLS", url: "/_a1_1-117_14-testadm_2-1.html" },
  { group: "Cài đặt", name: "Dịch vụ trong Đ.thuốc", url: "/_a1_1-117_14-xutri_2-1.html" },
  { group: "Cài đặt", name: "Thuốc - Vật tư (off)", url: "/_a1_1-117_14-drugadm0_2-1.html" },
  { group: "Cài đặt", name: "Khoản mục Phiếu thu", url: "/_a1_1-117_14-cateb3_2-1.html" },
  { group: "Cài đặt", name: "Khoản mục Phiếu chi", url: "/_a1_1-117_14-cateb5_2-1.html" },
  { group: "Cài đặt", name: "Tài khoản tiền", url: "/_a1_1-117_14-cateb4_2-1.html" },
  { group: "Cài đặt", name: "Nhà cung cấp", url: "/_a1_1-117_14-Supplier_2-1.html" },
];

// ── Types ─────────────────────────────────────────────────────────────────────

interface CapturedCall {
  method:      string;
  url:         string;
  path:        string;
  query:       string;
  postBody:    string;
  status:      number;
  contentType: string;
  bodyPreview: string;
  resourceType: string;
  trigger:     string;     // "page-load" | "tab-click" | "pagination" | "button-click" | "ajax-probe"
}

interface PageResult {
  group:       string;
  name:        string;
  url:         string;
  status:      number;
  calls:       CapturedCall[];
  tabs:        string[];      // tab labels found
  buttons:     string[];      // clickable action buttons found
  hasTable:    boolean;
  rowCount:    number;
  hasPagination: boolean;
  pageCount:   number;
}

// ── Network collector ─────────────────────────────────────────────────────────

function createCollector(page: Page, trigger: string): {
  calls: CapturedCall[];
  start: () => void;
  stop: () => void;
} {
  const calls: CapturedCall[] = [];

  const resHandler = async (res: PwResponse) => {
    const req = res.request();
    const type = req.resourceType();
    // Capture XHR, fetch, and document navigations (but skip static assets)
    if (type !== "xhr" && type !== "fetch" && type !== "document") return;
    // Skip the page's own navigation document
    if (type === "document" && req.url().includes(".html")) return;

    try {
      const urlObj  = new URL(req.url());
      // Skip external domains
      if (!req.url().startsWith(BASE)) return;

      let bodyPreview = "";
      try { bodyPreview = (await res.text()).slice(0, 800); } catch { /* consumed */ }

      calls.push({
        method:       req.method(),
        url:          req.url(),
        path:         urlObj.pathname,
        query:        urlObj.search,
        postBody:     req.postData()?.slice(0, 400) ?? "",
        status:       res.status(),
        contentType:  res.headers()["content-type"] ?? "",
        bodyPreview,
        resourceType: type,
        trigger,
      });
    } catch { /* skip */ }
  };

  return {
    calls,
    start: () => { page.on("response", resHandler); },
    stop:  () => { page.removeListener("response", resHandler); },
  };
}

// ── Page interaction helpers ──────────────────────────────────────────────────

/** Click all tab-like elements and capture XHR for each */
async function probeTabs(page: Page): Promise<{ labels: string[]; calls: CapturedCall[] }> {
  const allCalls: CapturedCall[] = [];

  const tabSelectors = [
    ".nav-tabs a, .nav-tabs li",
    ".tab-header a, .tab-header li",
    "[role=tab]",
    ".ui-tabs-nav a",
    ".tabs a, .tabs li a",
    ".tabstrip a",
  ];

  const tabLabels = await page.evaluate(new Function(`
    var tabs = [];
    var sels = ${JSON.stringify(tabSelectors)};
    for (var i = 0; i < sels.length; i++) {
      var els = document.querySelectorAll(sels[i]);
      for (var j = 0; j < els.length; j++) {
        var text = (els[j].textContent || "").trim();
        if (text && text.length < 60) tabs.push(text);
      }
    }
    return tabs.filter(function(v, i, a) { return a.indexOf(v) === i; });
  `) as () => string[]);

  if (tabLabels.length === 0) return { labels: [], calls: [] };

  // Click each tab and collect XHR
  for (let i = 0; i < Math.min(tabLabels.length, 8); i++) {
    const label = tabLabels[i];
    const collector = createCollector(page, `tab: ${label}`);
    collector.start();

    try {
      // Try clicking by text content
      const tab = page.locator(`text="${label}"`).first();
      if (await tab.isVisible({ timeout: 1000 }).catch(() => false)) {
        await tab.click({ timeout: 3000 });
        await page.waitForTimeout(1500);
      }
    } catch { /* tab not clickable */ }

    collector.stop();
    allCalls.push(...collector.calls);
  }

  return { labels: tabLabels, calls: allCalls };
}

/** Click pagination and capture what it triggers */
async function probePagination(page: Page): Promise<{
  hasPagination: boolean;
  pageCount: number;
  calls: CapturedCall[];
}> {
  const allCalls: CapturedCall[] = [];

  // Detect pagination
  const pagInfo = await page.evaluate(new Function(`
    var pages = document.querySelectorAll(".pager input[type=button], .pager a, .pagination a, [onclick*='goto_page']");
    var count = 0;
    for (var i = 0; i < pages.length; i++) {
      var val = parseInt(pages[i].value || pages[i].textContent || "0");
      if (val > count) count = val;
    }
    return { has: pages.length > 0, count: count };
  `) as () => { has: boolean; count: number });

  if (!pagInfo.has) return { hasPagination: false, pageCount: 0, calls: [] };

  // Click page 2 to see what XHR it triggers
  const collector = createCollector(page, "pagination:page2");
  collector.start();

  try {
    // Common pagination patterns in ASP.NET
    const page2 = page.locator("input[value='2'][onclick*='goto_page'], .pager a:has-text('2')").first();
    if (await page2.isVisible({ timeout: 1000 }).catch(() => false)) {
      await page2.click({ timeout: 3000 });
      await page.waitForTimeout(2000);
    }
  } catch { /* no page 2 */ }

  collector.stop();
  allCalls.push(...collector.calls);

  return { hasPagination: true, pageCount: pagInfo.count, calls: allCalls };
}

/** Find and click action buttons (Thêm mới, Xuất Excel, search, filter) */
async function probeActions(page: Page): Promise<{ labels: string[]; calls: CapturedCall[] }> {
  const allCalls: CapturedCall[] = [];

  const actionInfo = await page.evaluate(new Function(`
    var actions = [];
    // Common action buttons
    var els = document.querySelectorAll(
      "a.btn, button.btn, input[type=button], input[type=submit], " +
      "[class*='toolbar'] a, [class*='toolbar'] button, " +
      ".action a, .actions a, .btn-toolbar a"
    );
    for (var i = 0; i < els.length; i++) {
      var text = (els[i].textContent || els[i].value || "").trim();
      var onclick = els[i].getAttribute("onclick") || "";
      var href = els[i].getAttribute("href") || "";
      if (text && text.length < 60) {
        actions.push({ text: text, onclick: onclick.slice(0, 150), href: href.slice(0, 150) });
      }
    }
    // Also check for export/print links
    var exports = document.querySelectorAll("a[href*='export'], a[href*='print'], a[href*='excel'], a[onclick*='export'], a[onclick*='print']");
    for (var i = 0; i < exports.length; i++) {
      var text = (exports[i].textContent || "").trim();
      actions.push({ text: text || "export/print", onclick: (exports[i].getAttribute("onclick") || "").slice(0, 150), href: (exports[i].getAttribute("href") || "").slice(0, 150) });
    }
    return actions.filter(function(v, i, a) {
      return a.findIndex(function(x) { return x.text === v.text; }) === i;
    });
  `) as () => Array<{ text: string; onclick: string; href: string }>);

  // Try clicking "Xuất Excel" or search/filter buttons to see XHR calls
  const safeButtons = actionInfo.filter(a =>
    /xuất|export|excel|tìm|search|lọc|filter|tải|download/i.test(a.text)
  );

  for (const btn of safeButtons.slice(0, 3)) {
    const collector = createCollector(page, `button: ${btn.text}`);
    collector.start();

    try {
      const el = page.locator(`text="${btn.text}"`).first();
      if (await el.isVisible({ timeout: 1000 }).catch(() => false)) {
        await el.click({ timeout: 3000 });
        await page.waitForTimeout(1500);
      }
    } catch { /* skip */ }

    collector.stop();
    allCalls.push(...collector.calls);
  }

  return { labels: actionInfo.map(a => a.text), calls: allCalls };
}

// ── Extended ajaxh.axd brute-force ────────────────────────────────────────────

async function probeAjaxBrute(page: Page): Promise<CapturedCall[]> {
  console.log("\n[xhr-map] === Brute-force /ajaxh.axd actions ===\n");

  // Extended list beyond what probe.ts already tried
  const actions = [
    // Activity tabs (known)
    "action=activity&t=1", "action=activity&t=2", "action=activity&t=3",
    "action=activity&t=4", "action=activity&t=5", "action=activity&t=6",
    "action=activity&t=7", "action=activity&t=8", "action=activity&t=9", "action=activity&t=10",
    // Possible data actions
    "action=search", "action=search&q=test",
    "action=patients", "action=patient",
    "action=dashboard", "action=home",
    "action=calendar", "action=appointments", "action=apm",
    "action=notification", "action=notifications",
    "action=stat", "action=stats", "action=statistics",
    "action=report", "action=reports",
    // Guesses based on ASP.NET / vietmis patterns
    "action=drug", "action=drugs", "action=medicine",
    "action=presc", "action=prescription",
    "action=bill", "action=bills", "action=invoice",
    "action=service", "action=services",
    "action=test", "action=tests", "action=cls",
    "action=voucher", "action=receipt",
    "action=stock", "action=inventory", "action=warehouse",
    "action=supplier", "action=suppliers",
    "action=category", "action=categories", "action=cat",
    "action=user", "action=users", "action=account",
    "action=group", "action=groups",
    "action=log", "action=logs", "action=audit",
    "action=config", "action=settings", "action=setting",
    "action=print", "action=export",
    "action=upload", "action=file", "action=files",
    "action=template", "action=templates",
    "action=save", "action=delete", "action=update",
    "action=list", "action=get", "action=load",
    "action=autocomplete", "action=suggest", "action=lookup",
    "action=check", "action=validate", "action=verify",
    "action=count", "action=total", "action=sum",
    "action=chart", "action=graph",
    "action=menu", "action=nav",
    "action=init", "action=info",
    // ICD / diagnosis
    "action=icd", "action=diagnosis",
    // Vietnamese-specific
    "action=benhnhan", "action=lichhen", "action=khambenh",
    "action=donthuoc", "action=hoadon", "action=thuoc",
  ];

  // Also try different endpoints
  const endpoints = ["/ajaxh.axd", "/fmgr.axd", "/ajax.axd", "/api.axd", "/handler.axd", "/data.axd"];

  const results: CapturedCall[] = [];

  for (const endpoint of endpoints) {
    const isKnown = endpoint === "/ajaxh.axd" || endpoint === "/fmgr.axd";
    const actionsToTest = endpoint === "/ajaxh.axd" ? actions
      : endpoint === "/fmgr.axd"
        ? ["action=init", "action=info", "action=dirfile&dir=%2F", "action=list", "action=upload"]
        : ["action=init", "action=list", "action=get", "action=search"];

    for (const body of actionsToTest) {
      try {
        const result = await page.evaluate(new Function("args", `
          var endpoint = args.endpoint;
          var body = args.body;
          return fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: body,
          }).then(function(res) {
            return res.text().then(function(text) {
              return {
                status: res.status,
                contentType: res.headers.get("content-type") || "",
                body: text.slice(0, 800),
              };
            });
          }).catch(function(err) {
            return { status: 0, contentType: "", body: "FETCH_ERROR: " + err.message };
          });
        `) as (args: { endpoint: string; body: string }) => Promise<any>, { endpoint, body });

        const hasContent = result.body.length > 10 && result.status === 200;
        const isEmpty = !hasContent || result.body === "" || result.body === "null" || result.body === "[]" || result.body === "{}";

        if (hasContent && !isEmpty) {
          console.log(`[xhr-map]   POST ${endpoint} ${body} -> ${result.status} (${result.body.length} chars) HAS CONTENT`);
        } else if (!isKnown && result.status === 404) {
          // Skip unknown endpoints that 404
          continue;
        }

        results.push({
          method: "POST",
          url: `${BASE}${endpoint}`,
          path: endpoint,
          query: "",
          postBody: body,
          status: result.status,
          contentType: result.contentType,
          bodyPreview: result.body.slice(0, 800),
          resourceType: "fetch",
          trigger: `ajax-probe: ${endpoint}`,
        });
      } catch { /* skip */ }
    }
  }

  // Summarize
  const withContent = results.filter(r => r.bodyPreview.length > 10 && r.status === 200);
  console.log(`[xhr-map]   Tested ${results.length} endpoint+action combos, ${withContent.length} returned content`);

  return results;
}

// ── Report writer ─────────────────────────────────────────────────────────────

async function writeReport(pageResults: PageResult[], ajaxResults: CapturedCall[]): Promise<void> {
  await fs.mkdir(DOCS_AGENTS, { recursive: true });

  const lines: string[] = [
    "# Vietmis XHR/API Map — Deep Discovery",
    `Date: ${new Date().toISOString().slice(0, 16).replace("T", " ")} (UTC)`,
    `Target: ${BASE}`,
    "",
    "---",
    "",
  ];

  // ── Summary ──────────────────────────────────────────────────────────────
  const allPageCalls = pageResults.flatMap(p => p.calls);
  const uniquePaths = [...new Set(allPageCalls.map(c => `${c.method} ${c.path}`))];

  lines.push("## Summary", "");
  lines.push(`- **Pages visited**: ${pageResults.length}`);
  lines.push(`- **Total XHR/fetch calls captured**: ${allPageCalls.length}`);
  lines.push(`- **Unique endpoints**: ${uniquePaths.length}`);
  lines.push(`- **Ajax brute-force results with content**: ${ajaxResults.filter(r => r.bodyPreview.length > 10 && r.status === 200).length}`);
  lines.push("");

  // ── Unique API endpoints (deduplicated) ──────────────────────────────────
  lines.push("## Unique API Endpoints Discovered", "");
  lines.push("| Method | Path | Post Body (pattern) | Triggered By | Response Type |");
  lines.push("|--------|------|---------------------|--------------|---------------|");

  const seen = new Set<string>();
  const dedupedCalls = [...allPageCalls, ...ajaxResults.filter(r => r.bodyPreview.length > 10 && r.status === 200)];

  for (const c of dedupedCalls) {
    // Normalize post body to show the action pattern, not specific data
    const bodyPattern = c.postBody
      .replace(/__VIEWSTATE=[^&]+/g, "__VIEWSTATE=...")
      .replace(/__EVENTVALIDATION=[^&]+/g, "__EVENTVALIDATION=...")
      .slice(0, 100);
    const key = `${c.method}|${c.path}|${bodyPattern}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const ct = c.contentType.includes("json") ? "JSON"
      : c.contentType.includes("html") ? "HTML"
      : c.contentType.includes("xml") ? "XML"
      : c.contentType.includes("text") ? "text"
      : c.contentType || "?";

    lines.push(`| ${c.method} | \`${c.path}\` | \`${bodyPattern}\` | ${c.trigger} | ${ct} |`);
  }
  lines.push("");

  // ── Per-page details ─────────────────────────────────────────────────────
  lines.push("## Per-Page Details", "");

  let currentGroup = "";
  for (const pg of pageResults) {
    if (pg.group !== currentGroup) {
      currentGroup = pg.group;
      lines.push(`### ${currentGroup}`, "");
    }

    const callCount = pg.calls.length;
    const tabInfo = pg.tabs.length > 0 ? ` | tabs: ${pg.tabs.join(", ")}` : "";
    const pageInfo = pg.hasPagination ? ` | ${pg.pageCount} pages` : "";
    const tableInfo = pg.hasTable ? ` | ${pg.rowCount} rows` : "";

    lines.push(`#### ${pg.name}`);
    lines.push(`URL: \`${pg.url}\` | XHR calls: ${callCount}${tabInfo}${pageInfo}${tableInfo}`, "");

    if (pg.calls.length > 0) {
      lines.push("| Method | Path | Post Body | Status | Content-Type |");
      lines.push("|--------|------|-----------|--------|--------------|");
      for (const c of pg.calls) {
        const body = c.postBody.replace(/__VIEWSTATE=[^&]+/g, "__VIEWSTATE=...").slice(0, 80);
        lines.push(`| ${c.method} | \`${c.path}\` | \`${body}\` | ${c.status} | ${c.contentType.slice(0, 30)} |`);
      }
      lines.push("");
    }

    if (pg.buttons.length > 0) {
      lines.push(`**Action buttons**: ${pg.buttons.join(", ")}`, "");
    }
  }

  // ── Ajax brute-force results ─────────────────────────────────────────────
  lines.push("## Ajax Brute-Force Results", "");
  lines.push("Only showing actions that returned content (status 200, body > 10 chars).", "");

  const withContent = ajaxResults.filter(r => r.bodyPreview.length > 10 && r.status === 200);
  if (withContent.length > 0) {
    lines.push("| Endpoint | Action | Content-Type | Preview |");
    lines.push("|----------|--------|--------------|---------|");
    for (const r of withContent) {
      const preview = r.bodyPreview
        .replace(/\n/g, " ")
        .replace(/\|/g, "\\|")
        .slice(0, 120);
      lines.push(`| \`${r.path}\` | \`${r.postBody}\` | ${r.contentType.slice(0, 25)} | ${preview}... |`);
    }
    lines.push("");

    // Full previews for interesting ones
    lines.push("### Response Previews", "");
    for (const r of withContent) {
      lines.push(`**\`${r.path}\` — \`${r.postBody}\`**:`, "```", r.bodyPreview.slice(0, 500), "```", "");
    }
  } else {
    lines.push("No new endpoints found beyond known ones.", "");
  }

  // ── Discovered .axd endpoints ────────────────────────────────────────────
  const allEndpoints = [...new Set(ajaxResults.map(r => r.path))];
  const reachable = allEndpoints.filter(ep =>
    ajaxResults.some(r => r.path === ep && r.status !== 404 && r.status !== 0)
  );
  const unreachable = allEndpoints.filter(ep =>
    ajaxResults.every(r => r.path !== ep || r.status === 404 || r.status === 0)
  );

  lines.push("## Endpoint Reachability", "");
  lines.push(`**Reachable** (non-404): ${reachable.map(e => `\`${e}\``).join(", ")}`, "");
  if (unreachable.length > 0) {
    lines.push(`**Not found** (404): ${unreachable.map(e => `\`${e}\``).join(", ")}`, "");
  }

  await fs.writeFile(OUTPUT_PATH, lines.join("\n"), "utf-8");
  console.log(`\n[xhr-map] report written to: ${OUTPUT_PATH}`);
}

// ── Main ──────────────────────────────────────────────────────────────────────

export async function crawlerXhrMap(): Promise<void> {
  console.log("[xhr-map] starting deep XHR discovery across all pages...");
  console.log(`[xhr-map] will visit ${SITE_MAP.length} pages\n`);

  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  const pageResults: PageResult[] = [];

  for (let i = 0; i < SITE_MAP.length; i++) {
    const entry = SITE_MAP[i];
    const progress = `[${i + 1}/${SITE_MAP.length}]`;
    console.log(`\n[xhr-map] ${progress} ${entry.group} > ${entry.name}`);

    // Collect network calls during page load
    const loadCollector = createCollector(page, "page-load");
    loadCollector.start();

    let status = 0;
    try {
      const res = await page.goto(`${BASE}${entry.url}`, {
        waitUntil: "domcontentloaded", timeout: 20_000,
      });
      status = res?.status() ?? 0;
      await page.waitForTimeout(2000);
    } catch (err: any) {
      console.log(`[xhr-map]   FAILED: ${err.message.slice(0, 60)}`);
      loadCollector.stop();
      pageResults.push({
        group: entry.group, name: entry.name, url: entry.url,
        status: 0, calls: [], tabs: [], buttons: [],
        hasTable: false, rowCount: 0, hasPagination: false, pageCount: 0,
      });
      continue;
    }

    loadCollector.stop();
    const loadCalls = [...loadCollector.calls];

    // Get table info
    const tableInfo = await page.evaluate(new Function(`
      var table = document.querySelector("table tbody");
      if (!table) return { hasTable: false, rowCount: 0 };
      return { hasTable: true, rowCount: table.querySelectorAll("tr").length };
    `) as () => { hasTable: boolean; rowCount: number });

    // Probe tabs
    const tabResult = await probeTabs(page);

    // Probe pagination
    const pagResult = await probePagination(page);

    // Probe action buttons
    const actionResult = await probeActions(page);

    const allCalls = [...loadCalls, ...tabResult.calls, ...pagResult.calls, ...actionResult.calls];

    console.log(`[xhr-map]   status=${status} | ${allCalls.length} XHR calls | ${tabResult.labels.length} tabs | ${tableInfo.rowCount} rows`);
    if (allCalls.length > 0) {
      for (const c of allCalls) {
        const bodyShort = c.postBody.replace(/__VIEWSTATE=[^&]+/g, "VS=...").slice(0, 60);
        console.log(`[xhr-map]     ${c.method} ${c.path} ${bodyShort} [${c.trigger}]`);
      }
    }

    pageResults.push({
      group: entry.group,
      name: entry.name,
      url: entry.url,
      status,
      calls: allCalls,
      tabs: tabResult.labels,
      buttons: actionResult.labels,
      hasTable: tableInfo.hasTable,
      rowCount: tableInfo.rowCount,
      hasPagination: pagResult.hasPagination,
      pageCount: pagResult.pageCount,
    });
  }

  // Brute-force ajax endpoints
  const ajaxResults = await probeAjaxBrute(page);

  await closeBrowser();
  await writeReport(pageResults, ajaxResults);

  // Print summary
  const totalCalls = pageResults.reduce((sum, p) => sum + p.calls.length, 0);
  const pagesWithXhr = pageResults.filter(p => p.calls.length > 0).length;
  const ajaxHits = ajaxResults.filter(r => r.bodyPreview.length > 10 && r.status === 200).length;

  console.log("\n[xhr-map] ══════════════════════════════════════════");
  console.log(`[xhr-map] DONE — ${SITE_MAP.length} pages visited`);
  console.log(`[xhr-map]   ${pagesWithXhr} pages had XHR calls (${totalCalls} total)`);
  console.log(`[xhr-map]   ${ajaxHits} ajax brute-force actions returned content`);
  console.log(`[xhr-map]   Report: docs/agents/vietmis-xhr-map.md`);
  console.log("[xhr-map] ══════════════════════════════════════════\n");
}
