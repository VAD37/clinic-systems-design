/**
 * probe.ts — deep endpoint discovery for vietmis.vn
 *
 * Systematically discovers all GET/POST endpoints by:
 * 1. Testing REST-like detail URLs (e.g. /presc/{code}, /patient/{code})
 * 2. Clicking "Xem" (view) buttons on list pages to find detail patterns
 * 3. Intercepting all XHR during page loads, form submissions, pagination
 * 4. Testing /ajaxh.axd with various action params
 * 5. Extracting form fields and hidden inputs from key pages
 *
 * Run: npm run crawler -- --action=probe
 * Output: docs/agents/vietmis-endpoints.md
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
const OUTPUT_PATH   = path.join(DOCS_AGENTS, "vietmis-endpoints.md");
const BASE          = config.vietmis.baseUrl;

// ── Types ────────────────────────────────────────────────────────────────────

interface EndpointResult {
  method:      string;
  url:         string;
  status:      number;
  contentType: string;
  bodyPreview: string;
  source:      string;  // how we discovered it
}

interface DetailPageResult {
  entity:     string;
  code:       string;
  url:        string;
  status:     number;
  fields:     string[];   // extracted field labels
  xhrCalls:   EndpointResult[];
}

// ── XHR collector ────────────────────────────────────────────────────────────

function collectXhr(page: Page, source: string): {
  results: EndpointResult[];
  start: () => void;
  stop: () => void;
} {
  const results: EndpointResult[] = [];

  const reqHandler = (req: PwRequest) => {
    const type = req.resourceType();
    if (type !== "xhr" && type !== "fetch") return;
    // Store request info — response handler will fill in status
  };

  const resHandler = async (res: PwResponse) => {
    const req = res.request();
    const type = req.resourceType();
    if (type !== "xhr" && type !== "fetch") return;

    try {
      const urlObj = new URL(req.url());
      const body = req.postData()?.slice(0, 300) ?? "";
      let preview = "";
      try {
        preview = (await res.text()).slice(0, 500);
      } catch { /* body consumed */ }

      results.push({
        method:      req.method(),
        url:         urlObj.pathname + urlObj.search,
        status:      res.status(),
        contentType: res.headers()["content-type"] ?? "",
        bodyPreview: body || preview.slice(0, 200),
        source,
      });
    } catch { /* skip */ }
  };

  return {
    results,
    start: () => {
      page.on("request", reqHandler);
      page.on("response", resHandler);
    },
    stop: () => {
      page.removeListener("request", reqHandler);
      page.removeListener("response", resHandler);
    },
  };
}

// ── Probe 1: Test REST detail endpoints ──────────────────────────────────────

async function probeRestEndpoints(page: Page): Promise<DetailPageResult[]> {
  console.log("\n[probe] === Probe 1: REST detail endpoints ===\n");

  // First, get a real prescription code from the Đơn thuốc list page
  await page.goto(`${BASE}/_a1_1-117_14-presc_2-1.html`, {
    waitUntil: "domcontentloaded", timeout: 20_000,
  });
  await page.waitForTimeout(2000);

  // Extract first row codes
  const codes = await page.evaluate(new Function(`
    var results = { presc: [], patient: [] };
    var rows = document.querySelectorAll("table tbody tr");
    for (var i = 0; i < Math.min(rows.length, 3); i++) {
      var text = rows[i].textContent || "";
      var dtMatch = text.match(/DT\\d{6,}/);
      var bnMatch = text.match(/BN\\d{6,}/);
      if (dtMatch) results.presc.push(dtMatch[0]);
      if (bnMatch) results.patient.push(bnMatch[0]);
    }

    // Also get from patient list
    return results;
  `) as () => any);

  console.log("[probe] extracted codes from list:", JSON.stringify(codes));

  // Also get patient codes from patient list
  await page.goto(`${BASE}/_a1_1-117_14-patient_2-1.html`, {
    waitUntil: "domcontentloaded", timeout: 20_000,
  });
  await page.waitForTimeout(2000);

  const patientCodes = await page.evaluate(new Function(`
    var results = [];
    var rows = document.querySelectorAll("table tbody tr");
    for (var i = 0; i < Math.min(rows.length, 3); i++) {
      var text = rows[i].textContent || "";
      var match = text.match(/BN\\d{6,}/);
      if (match) results.push(match[0]);
    }
    return results;
  `) as () => any);

  codes.patient = [...new Set([...codes.patient, ...patientCodes])];
  console.log("[probe] all codes:", JSON.stringify(codes));

  // Now get bill codes from bills page
  await page.goto(`${BASE}/_a1_1-117_14-bills_2-1.html`, {
    waitUntil: "domcontentloaded", timeout: 20_000,
  });
  await page.waitForTimeout(2000);

  const billCodes = await page.evaluate(new Function(`
    var results = [];
    var rows = document.querySelectorAll("table tbody tr");
    for (var i = 0; i < Math.min(rows.length, 3); i++) {
      var text = rows[i].textContent || "";
      var match = text.match(/HD\\d{6,}/);
      if (match) results.push(match[0]);
    }
    return results;
  `) as () => any);

  // Get CLS codes from Phiếu chỉ định CLS
  await page.goto(`${BASE}/_a1_1-117_14-pcd_2-1.html`, {
    waitUntil: "domcontentloaded", timeout: 20_000,
  });
  await page.waitForTimeout(2000);

  const pcdCodes = await page.evaluate(new Function(`
    var results = [];
    var rows = document.querySelectorAll("table tbody tr");
    for (var i = 0; i < Math.min(rows.length, 3); i++) {
      var text = rows[i].textContent || "";
      // Try various code patterns
      var match = text.match(/(PCD|CĐ|CLS)\\d{6,}/i);
      if (match) results.push(match[0]);
    }
    // Also extract any code-like patterns
    var allText = document.querySelector("table") ? document.querySelector("table").textContent : "";
    var allMatches = allText.match(/[A-Z]{2,4}\\d{6,}/g) || [];
    return { specific: results, allCodes: allMatches.slice(0, 10) };
  `) as () => any);

  console.log("[probe] bill codes:", billCodes);
  console.log("[probe] PCD codes:", JSON.stringify(pcdCodes));

  // Test URL patterns for each entity
  const urlPatterns: Array<{
    entity: string;
    paths: string[];
    codes: string[];
  }> = [
    {
      entity: "Prescription",
      paths: ["/presc/"],
      codes: codes.presc.slice(0, 1),
    },
    {
      entity: "Patient",
      paths: ["/patient/", "/contact/", "/bn/"],
      codes: codes.patient.slice(0, 1),
    },
    {
      entity: "Invoice",
      paths: ["/bill/", "/bills/", "/hoadon/", "/hd/"],
      codes: billCodes.slice(0, 1),
    },
    {
      entity: "Diagnostic (CLS)",
      paths: ["/pcd/", "/cls/", "/test/"],
      codes: pcdCodes.specific?.slice(0, 1) ?? pcdCodes.allCodes?.slice(0, 1) ?? [],
    },
  ];

  const results: DetailPageResult[] = [];

  for (const pattern of urlPatterns) {
    for (const code of pattern.codes) {
      for (const pathPrefix of pattern.paths) {
        const url = `${pathPrefix}${code}`;
        console.log(`[probe]   testing GET ${url}`);

        const xhr = collectXhr(page, `REST ${pattern.entity}`);
        xhr.start();

        try {
          const res = await page.goto(`${BASE}${url}`, {
            waitUntil: "domcontentloaded", timeout: 15_000,
          });
          await page.waitForTimeout(1500);
          xhr.stop();

          const status = res?.status() ?? 0;
          const finalUrl = page.url();
          const isRedirect = !finalUrl.includes(url);

          // Extract fields if we got a real page
          let fields: string[] = [];
          if (status === 200 && !isRedirect) {
            fields = await page.evaluate(new Function(`
              return Array.from(document.querySelectorAll("label, th, .field-label, [class*='label'], .lbl, .caption"))
                .map(function(el) { return (el.textContent || "").trim().replace(/\\s+/g, " "); })
                .filter(function(t) { return t.length > 1 && t.length < 80; })
                .filter(function(v, i, a) { return a.indexOf(v) === i; })
                .slice(0, 40);
            `) as () => any);
          }

          const result: DetailPageResult = {
            entity: pattern.entity,
            code,
            url,
            status,
            fields,
            xhrCalls: xhr.results,
          };

          const statusLabel = status === 200 && !isRedirect
            ? `✓ OK (${fields.length} fields)`
            : status === 200 && isRedirect
              ? `→ redirected to ${new URL(finalUrl).pathname}`
              : `✗ ${status}`;

          console.log(`[probe]     ${statusLabel}`);
          results.push(result);

          // If this path worked, skip other paths for same entity
          if (status === 200 && !isRedirect) break;
        } catch (err: any) {
          xhr.stop();
          console.log(`[probe]     ✗ error: ${err.message.slice(0, 60)}`);
        }
      }
    }
  }

  return results;
}

// ── Probe 2: Click "Xem" buttons to find detail URL patterns ─────────────────

async function probeViewButtons(page: Page): Promise<DetailPageResult[]> {
  console.log("\n[probe] === Probe 2: 'Xem' button detail URLs ===\n");

  const pagesToProbe = [
    { name: "Đơn thuốc", url: "/_a1_1-117_14-presc_2-1.html" },
    { name: "Phiếu CĐ CLS", url: "/_a1_1-117_14-pcd_2-1.html" },
    { name: "Phiếu phẫu thuật", url: "/_a1_1-117_14-ppt_2-1.html" },
    { name: "Hóa đơn", url: "/_a1_1-117_14-bills_2-1.html" },
    { name: "Danh sách BN khám", url: "/_a1_1-117_14-plist01_2-1.html" },
    { name: "Danh sách bệnh nhân", url: "/_a1_1-117_14-patient_2-1.html" },
    { name: "Hẹn tái khám", url: "/_a1_1-117_14-cal_2-1.html" },
  ];

  const results: DetailPageResult[] = [];

  for (const pg of pagesToProbe) {
    console.log(`[probe]   ${pg.name} (${pg.url})`);

    try {
      const xhr = collectXhr(page, `Xem:${pg.name}`);
      xhr.start();

      await page.goto(`${BASE}${pg.url}`, {
        waitUntil: "domcontentloaded", timeout: 20_000,
      });
      await page.waitForTimeout(2000);

      // Find "Xem" links/buttons — extract their href or onclick
      const viewActions = await page.evaluate(new Function(`
        var results = [];
        // Check for Xem links (most common pattern)
        var xemLinks = document.querySelectorAll('a[title="Xem"], a:has(i.fa-eye), td:last-child a, .btn-view, a.view');
        Array.from(xemLinks).forEach(function(el) {
          results.push({
            tag: "a",
            href: el.getAttribute("href") || "",
            onclick: el.getAttribute("onclick") || "",
            text: (el.textContent || "").trim().slice(0, 30),
            title: el.getAttribute("title") || "",
          });
        });

        // Check for Xem text buttons
        var allLinks = document.querySelectorAll("a, button");
        Array.from(allLinks).forEach(function(el) {
          var text = (el.textContent || "").trim();
          if (text === "Xem" || text === "View") {
            results.push({
              tag: el.tagName.toLowerCase(),
              href: el.getAttribute("href") || "",
              onclick: (el.getAttribute("onclick") || "").slice(0, 150),
              text: text,
              title: el.getAttribute("title") || "",
            });
          }
        });

        // Check table header for "Xem" column, then get matching td links
        var ths = document.querySelectorAll("th");
        var xemColIndex = -1;
        for (var i = 0; i < ths.length; i++) {
          if (ths[i].textContent.trim() === "Xem") { xemColIndex = i; break; }
        }
        if (xemColIndex >= 0) {
          var firstRow = document.querySelector("table tbody tr");
          if (firstRow) {
            var td = firstRow.children[xemColIndex];
            if (td) {
              var link = td.querySelector("a");
              if (link) {
                results.push({
                  tag: "a",
                  href: link.getAttribute("href") || "",
                  onclick: (link.getAttribute("onclick") || "").slice(0, 150),
                  text: "Xem (col " + xemColIndex + ")",
                  title: link.getAttribute("title") || "",
                });
              }
              // Check for any onclick on the td itself
              var tdOnclick = td.getAttribute("onclick") || "";
              if (tdOnclick) {
                results.push({
                  tag: "td",
                  href: "",
                  onclick: tdOnclick.slice(0, 150),
                  text: "Xem td onclick",
                  title: "",
                });
              }
            }
          }
        }

        // Also check for row click handlers
        var firstTr = document.querySelector("table tbody tr");
        if (firstTr) {
          results.push({
            tag: "tr",
            href: "",
            onclick: (firstTr.getAttribute("onclick") || "").slice(0, 150),
            text: "first row onclick",
            title: "",
          });
        }

        // Dedupe
        var seen = {};
        return results.filter(function(r) {
          var key = r.href + "|" + r.onclick;
          if (!key || key === "|" || seen[key]) return false;
          seen[key] = true;
          return true;
        });
      `) as () => any);

      console.log(`[probe]     found ${viewActions.length} view actions`);
      for (const va of viewActions) {
        const trigger = va.href || va.onclick || "(none)";
        console.log(`[probe]       <${va.tag}> "${va.text}" → ${trigger.slice(0, 100)}`);
      }

      // Click the first Xem link that has an href
      const xemWithHref = viewActions.find((a: any) => a.href && a.href !== "#");
      if (xemWithHref) {
        const detailUrl = xemWithHref.href;
        console.log(`[probe]     navigating to detail: ${detailUrl}`);

        await page.goto(
          detailUrl.startsWith("http") ? detailUrl : `${BASE}${detailUrl}`,
          { waitUntil: "domcontentloaded", timeout: 15_000 },
        );
        await page.waitForTimeout(1500);

        const fields = await page.evaluate(new Function(`
          return Array.from(document.querySelectorAll("label, th, .field-label, [class*='label'], .lbl, .caption, .col-title, td:first-child"))
            .map(function(el) { return (el.textContent || "").trim().replace(/\\s+/g, " "); })
            .filter(function(t) { return t.length > 1 && t.length < 80; })
            .filter(function(v, i, a) { return a.indexOf(v) === i; })
            .slice(0, 50);
        `) as () => any);

        xhr.stop();

        results.push({
          entity: pg.name,
          code: detailUrl,
          url: page.url().replace(BASE, ""),
          status: 200,
          fields,
          xhrCalls: xhr.results,
        });

        console.log(`[probe]     detail URL: ${page.url().replace(BASE, "")}`);
        console.log(`[probe]     fields (${fields.length}): ${fields.slice(0, 10).join(", ")}...`);
      } else {
        xhr.stop();

        // Try clicking an onclick-based Xem
        const xemWithOnclick = viewActions.find((a: any) => a.onclick);
        if (xemWithOnclick) {
          console.log(`[probe]     onclick Xem found: ${xemWithOnclick.onclick.slice(0, 80)}`);
        } else {
          console.log(`[probe]     no Xem action found`);
        }
      }
    } catch (err: any) {
      console.log(`[probe]     error: ${err.message.slice(0, 80)}`);
    }
  }

  return results;
}

// ── Probe 3: Test /ajaxh.axd action variants ─────────────────────────────────

async function probeAjaxEndpoints(page: Page): Promise<EndpointResult[]> {
  console.log("\n[probe] === Probe 3: /ajaxh.axd action variants ===\n");

  // Navigate to home first (ajaxh.axd works from the dashboard)
  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 20_000 });
  await page.waitForTimeout(2000);

  const actions = [
    // Known from activities.ts
    "action=activity&t=1",   // Đơn thuốc
    "action=activity&t=2",   // Phiếu CĐ CLS
    "action=activity&t=3",   // Hóa đơn
    // Guesses based on site patterns
    "action=activity&t=4",
    "action=activity&t=5",
    "action=search",
    "action=patients",
    "action=dashboard",
    "action=calendar",
    "action=notification",
    "action=stat",
    "action=report",
  ];

  const results: EndpointResult[] = [];

  for (const body of actions) {
    try {
      const result = await page.evaluate(new Function("body", `
        return fetch("/ajaxh.axd", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body,
        }).then(function(res) {
          return res.text().then(function(text) {
            return {
              status: res.status,
              contentType: res.headers.get("content-type") || "",
              body: text.slice(0, 500),
            };
          });
        });
      `) as (body: string) => any, body);

      const hasContent = result.body.length > 10 && result.status === 200;
      const label = hasContent ? "✓ has content" : `✗ empty/error (${result.status})`;
      console.log(`[probe]   POST /ajaxh.axd ${body} → ${label}`);

      results.push({
        method: "POST",
        url: "/ajaxh.axd",
        status: result.status,
        contentType: result.contentType,
        bodyPreview: `${body} → ${result.body.slice(0, 200)}`,
        source: "ajaxh probe",
      });
    } catch (err: any) {
      console.log(`[probe]   POST /ajaxh.axd ${body} → error: ${err.message.slice(0, 60)}`);
    }
  }

  // Also probe /fmgr.axd actions
  console.log("\n[probe]   --- /fmgr.axd ---");
  const fmgrActions = ["action=init", "action=info", "action=dirfile&dir=%2F"];
  for (const body of fmgrActions) {
    try {
      const result = await page.evaluate(new Function("body", `
        return fetch("/fmgr.axd", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: body,
        }).then(function(res) {
          return res.text().then(function(text) {
            return { status: res.status, body: text.slice(0, 300) };
          });
        });
      `) as (body: string) => any, body);

      console.log(`[probe]   POST /fmgr.axd ${body} → ${result.status} (${result.body.length} chars)`);
      results.push({
        method: "POST",
        url: "/fmgr.axd",
        status: result.status,
        contentType: "",
        bodyPreview: `${body} → ${result.body.slice(0, 200)}`,
        source: "fmgr probe",
      });
    } catch (err: any) {
      console.log(`[probe]   POST /fmgr.axd ${body} → error`);
    }
  }

  return results;
}

// ── Probe 4: Form fields & hidden inputs on key pages ────────────────────────

async function probeFormFields(page: Page): Promise<Array<{ pageName: string; fields: any[] }>> {
  console.log("\n[probe] === Probe 4: Form fields & hidden inputs ===\n");

  const pages = [
    { name: "Đơn thuốc", url: "/_a1_1-117_14-presc_2-1.html" },
    { name: "Danh sách bệnh nhân", url: "/_a1_1-117_14-patient_2-1.html" },
    { name: "Hẹn tái khám", url: "/_a1_1-117_14-cal_2-1.html" },
    { name: "Hóa đơn", url: "/_a1_1-117_14-bills_2-1.html" },
    { name: "Quản lý lịch hẹn", url: "/_a1_1-117_14-apm_2-1.html" },
  ];

  const results: Array<{ pageName: string; fields: any[] }> = [];

  for (const pg of pages) {
    await page.goto(`${BASE}${pg.url}`, {
      waitUntil: "domcontentloaded", timeout: 20_000,
    });
    await page.waitForTimeout(1500);

    const fields = await page.evaluate(new Function(`
      var results = [];

      // All form inputs
      Array.from(document.querySelectorAll("input, select, textarea")).forEach(function(el) {
        var type = el.getAttribute("type") || el.tagName.toLowerCase();
        var name = el.getAttribute("name") || "";
        var id = el.id || "";
        var value = el.value || "";
        if (type === "hidden" && !name) return;
        results.push({
          type: type,
          name: name,
          id: id,
          value: type === "hidden" ? value.slice(0, 100) : "",
          placeholder: el.getAttribute("placeholder") || "",
        });
      });

      return results;
    `) as () => any);

    console.log(`[probe]   ${pg.name}: ${fields.length} form fields`);
    const interesting = fields.filter((f: any) =>
      f.type === "hidden" || f.name.includes("date") || f.name.includes("search") ||
      f.name.includes("filter") || f.name.includes("page") || f.placeholder,
    );
    for (const f of interesting) {
      console.log(`[probe]     ${f.type} name="${f.name}" id="${f.id}" value="${f.value}" placeholder="${f.placeholder}"`);
    }

    results.push({ pageName: pg.name, fields });
  }

  return results;
}

// ── Report writer ────────────────────────────────────────────────────────────

async function writeReport(
  restResults: DetailPageResult[],
  viewResults: DetailPageResult[],
  ajaxResults: EndpointResult[],
  formResults: Array<{ pageName: string; fields: any[] }>,
): Promise<void> {
  await fs.mkdir(DOCS_AGENTS, { recursive: true });

  const lines: string[] = [
    "# Vietmis Endpoint Discovery — Probe Results",
    `Date: ${new Date().toISOString().slice(0, 16).replace("T", " ")} (UTC)`,
    `Target: ${BASE}`,
    "",
    "---",
    "",
  ];

  // REST endpoints
  lines.push("## 1. REST Detail Endpoints", "");
  lines.push("| Entity | URL tested | Status | Fields found |");
  lines.push("|--------|-----------|--------|--------------|");
  for (const r of restResults) {
    const fieldCount = r.fields.length > 0 ? `${r.fields.length} fields` : "-";
    lines.push(`| ${r.entity} | \`${r.url}\` | ${r.status} | ${fieldCount} |`);
  }
  lines.push("");

  // Detail fields for successful REST endpoints
  const successfulRest = restResults.filter((r) => r.status === 200 && r.fields.length > 0);
  for (const r of successfulRest) {
    lines.push(`### ${r.entity} detail fields (\`${r.url}\`)`, "");
    r.fields.forEach((f) => lines.push(`- ${f}`));
    lines.push("");
  }

  // View button discoveries
  lines.push("## 2. 'Xem' (View) Button Detail URLs", "");
  lines.push("| Page | Detail URL | Status | Fields |");
  lines.push("|------|-----------|--------|--------|");
  for (const r of viewResults) {
    lines.push(`| ${r.entity} | \`${r.url}\` | ${r.status} | ${r.fields.length} |`);
  }
  lines.push("");

  for (const r of viewResults) {
    if (r.fields.length > 0) {
      lines.push(`### ${r.entity} detail fields`, "");
      r.fields.forEach((f) => lines.push(`- ${f}`));
      lines.push("");
    }
    if (r.xhrCalls.length > 0) {
      lines.push(`### ${r.entity} XHR during detail view`, "");
      lines.push("| Method | URL | Body |");
      lines.push("|--------|-----|------|");
      for (const x of r.xhrCalls) {
        lines.push(`| ${x.method} | \`${x.url}\` | \`${x.bodyPreview.slice(0, 80)}\` |`);
      }
      lines.push("");
    }
  }

  // Ajax endpoints
  lines.push("## 3. /ajaxh.axd & /fmgr.axd Actions", "");
  lines.push("| Method | URL | Action | Status | Has Content |");
  lines.push("|--------|-----|--------|--------|-------------|");
  for (const r of ajaxResults) {
    const action = r.bodyPreview.split(" → ")[0] ?? "";
    const hasContent = r.bodyPreview.split(" → ")[1]?.length > 10 ? "yes" : "no";
    lines.push(`| ${r.method} | \`${r.url}\` | \`${action}\` | ${r.status} | ${hasContent} |`);
  }
  lines.push("");

  // Interesting ajax responses
  const withContent = ajaxResults.filter((r) => {
    const response = r.bodyPreview.split(" → ")[1] ?? "";
    return response.length > 10 && r.status === 200;
  });
  if (withContent.length > 0) {
    lines.push("### Response previews", "");
    for (const r of withContent) {
      const [action, response] = r.bodyPreview.split(" → ");
      lines.push(`**\`${action}\`**:`, "```", response?.slice(0, 300) ?? "", "```", "");
    }
  }

  // Form fields
  lines.push("## 4. Form Fields & Hidden Inputs", "");
  for (const pg of formResults) {
    lines.push(`### ${pg.pageName}`, "");
    const hidden = pg.fields.filter((f: any) => f.type === "hidden");
    const visible = pg.fields.filter((f: any) => f.type !== "hidden");

    if (hidden.length > 0) {
      lines.push("**Hidden inputs:**");
      lines.push("| name | value |");
      lines.push("|------|-------|");
      for (const f of hidden) {
        lines.push(`| \`${f.name}\` | \`${f.value}\` |`);
      }
      lines.push("");
    }

    if (visible.length > 0) {
      lines.push("**Visible inputs:**");
      lines.push("| type | name/id | placeholder |");
      lines.push("|------|---------|-------------|");
      for (const f of visible) {
        lines.push(`| ${f.type} | \`${f.name || f.id}\` | ${f.placeholder} |`);
      }
      lines.push("");
    }
  }

  await fs.writeFile(OUTPUT_PATH, lines.join("\n"), "utf-8");
  console.log(`\n[probe] report written to: ${OUTPUT_PATH}`);
}

// ── Main ─────────────────────────────────────────────────────────────────────

export async function crawlerProbe(): Promise<void> {
  console.log("[probe] starting deep endpoint discovery...");

  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  const restResults = await probeRestEndpoints(page);
  const viewResults = await probeViewButtons(page);
  const ajaxResults = await probeAjaxEndpoints(page);
  const formResults = await probeFormFields(page);

  await closeBrowser();
  await writeReport(restResults, viewResults, ajaxResults, formResults);

  console.log("[probe] done.");
}
