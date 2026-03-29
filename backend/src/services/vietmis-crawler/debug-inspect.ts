/**
 * debug-inspect.ts — Save screenshot + HTML + DOM summary for any vietmis.vn page.
 *
 * Uses the authenticated crawler session to navigate to any page, then saves:
 *   exports/debug/{slug}.png    — full-page screenshot
 *   exports/debug/{slug}.html   — full page outerHTML
 *   exports/debug/{slug}.json   — structured DOM summary (tables, form rows, images)
 *
 * The JSON is designed for AI agent analysis: shows column counts and sample row
 * content so you can diagnose extraction bugs without reading the whole HTML file.
 *
 * CLI:
 *   npm run crawler -- --action=debug-inspect --id=BN990000005
 *   npm run crawler -- --action=debug-inspect --url=/_a1_1-117_14-patient_2-1.html
 *   npm run crawler -- --action=debug-inspect --url=https://clinic.vietmis.vn/patient/BN990000005
 */

import fs from "fs/promises";
import path from "path";
import type { Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";

const SVC = "debug-inspect";
const DEBUG_DIR = path.resolve("exports", "debug");

// ── URL resolver ───────────────────────────────────────────────────────────────

function resolveTargetUrl(args: Record<string, string>): string {
  if (args.id) return `${config.vietmis.baseUrl}/patient/${args.id}`;
  if (args.url) {
    return args.url.startsWith("http")
      ? args.url
      : `${config.vietmis.baseUrl}${args.url}`;
  }
  throw new Error("Provide --id=BN... or --url=/path\n  Examples:\n    --id=BN990000005\n    --url=/_a1_1-117_14-patient_2-1.html");
}

function makeSlug(targetUrl: string, args: Record<string, string>): string {
  const id = args.id || targetUrl.split("/").filter(Boolean).pop()?.replace(/[^a-zA-Z0-9_-]/g, "-") || "page";
  return `${id}-${Date.now()}`;
}

// ── DOM summary extractor ──────────────────────────────────────────────────────

interface DomSummary {
  url: string;
  title: string;
  images: Array<{ src: string; alt: string }>;
  tables: Array<{
    index: number;
    rowCount: number;
    columnCounts: number[];
    sampleRows: string[][];
  }>;
  formRows: Array<{ label: string; colCount: number; value: string }>;
}

async function extractDomSummary(page: Page, pageUrl: string): Promise<DomSummary> {
  return page.evaluate(new Function("pageUrl", `
    var summary = {
      url: pageUrl,
      title: document.title || "",
      images: [],
      tables: [],
      formRows: []
    };

    // All images
    var imgs = document.querySelectorAll("img");
    for (var i = 0; i < imgs.length; i++) {
      summary.images.push({ src: imgs[i].src || "", alt: imgs[i].alt || "" });
    }

    // Tables — show row count, column count pattern, and first 6 rows as sample
    var tables = document.querySelectorAll("table");
    for (var t = 0; t < tables.length; t++) {
      var trs = tables[t].querySelectorAll("tr");
      var colCounts = [];
      var sampleRows = [];
      for (var r = 0; r < trs.length; r++) {
        var tds = trs[r].querySelectorAll("td, th");
        colCounts.push(tds.length);
        if (r < 6) {
          var cells = [];
          for (var c = 0; c < tds.length; c++) cells.push((tds[c].textContent || "").trim());
          sampleRows.push(cells);
        }
      }
      summary.tables.push({
        index: t,
        rowCount: trs.length,
        columnCounts: colCounts,
        sampleRows: sampleRows
      });
    }

    // Form rows: any <tr> whose first <td> looks like a Vietnamese field label
    var allTrs = document.querySelectorAll("tr");
    for (var i = 0; i < allTrs.length; i++) {
      var tds = allTrs[i].querySelectorAll("td");
      if (tds.length < 2) continue;
      var label = (tds[0].textContent || "").replace(/:/g, "").trim();
      if (!label || label.match(/^[0-9]/)) continue;
      summary.formRows.push({
        label: label,
        colCount: tds.length,
        value: tds.length >= 3
          ? (tds[2].textContent || "").trim()
          : (tds[1].textContent || "").trim()
      });
    }

    return summary;
  `) as (url: string) => DomSummary, pageUrl);
}

// ── Main ───────────────────────────────────────────────────────────────────────

export async function crawlerDebugInspect(): Promise<void> {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );

  const targetUrl = resolveTargetUrl(args);
  const slug = makeSlug(targetUrl, args);

  await fs.mkdir(DEBUG_DIR, { recursive: true });

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  logger.info(SVC, `Navigating to: ${targetUrl}`);
  await page.goto(targetUrl, { waitUntil: "networkidle" });

  const screenshotPath = path.join(DEBUG_DIR, `${slug}.png`);
  const htmlPath       = path.join(DEBUG_DIR, `${slug}.html`);
  const jsonPath       = path.join(DEBUG_DIR, `${slug}.json`);

  // Full-page screenshot
  await page.screenshot({ path: screenshotPath, fullPage: true });
  logger.info(SVC, `Screenshot → ${path.basename(screenshotPath)}`);

  // Full HTML
  const html = await page.evaluate(`document.documentElement.outerHTML`) as string;
  await fs.writeFile(htmlPath, html, "utf-8");
  logger.info(SVC, `HTML dump  → ${path.basename(htmlPath)}`);

  // DOM summary JSON
  const summary = await extractDomSummary(page, targetUrl);
  await fs.writeFile(jsonPath, JSON.stringify(summary, null, 2), "utf-8");
  logger.info(SVC, `DOM JSON   → ${path.basename(jsonPath)}`);

  await closeBrowser();

  // ── Print compact console summary ─────────────────────────────────────────
  const line = "═".repeat(62);
  console.log(`\n${line}`);
  console.log(`  URL:    ${summary.url}`);
  console.log(`  Title:  ${summary.title}`);
  console.log(`  Images: ${summary.images.length} total  (${summary.images.filter((i) => i.src.includes("/_HS_/")).length} patient photos)`);
  console.log(`\n  Tables (${summary.tables.length}):`);

  summary.tables.forEach((t) => {
    const colPattern = [...new Set(t.columnCounts)].join(" / ");
    console.log(`    [${t.index}] ${t.rowCount} rows  col-counts: ${colPattern}`);
    t.sampleRows.slice(0, 4).forEach((row) =>
      console.log(`         ${JSON.stringify(row)}`),
    );
  });

  console.log(`\n  Form rows (${summary.formRows.length}):`);
  summary.formRows.slice(0, 20).forEach((r) =>
    console.log(`    ${r.colCount}-col  "${r.label.padEnd(22)}"  →  "${r.value}"`),
  );

  console.log(`\n${line}`);
  console.log(`\nArtifacts in exports/debug/:`);
  console.log(`  ${slug}.png   ← open to visually inspect the page`);
  console.log(`  ${slug}.html  ← full source for deep inspection`);
  console.log(`  ${slug}.json  ← structured summary for agent analysis`);
}

// ── MHTML snapshot (CDP) ────────────────────────────────────────────────────
// Captures a complete single-file snapshot (html + all scripts/css/images inlined)
// using Playwright's CDP Page.captureSnapshot. Output is a .mhtml file browsers
// can open directly, with full original JS source preserved.
//
// CLI:
//   npm run crawler -- --action=snapshot-page --url=/_a1_1-117_14-patient_2-1.html
//   npm run crawler -- --action=snapshot-page --url=/_a1_1-117_14-presc_2-1.html

export async function crawlerSnapshotPage(): Promise<void> {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );

  const targetUrl = resolveTargetUrl(args);
  const slug = makeSlug(targetUrl, args);

  await fs.mkdir(DEBUG_DIR, { recursive: true });

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  logger.info(SVC, `Navigating to: ${targetUrl}`);
  await page.goto(targetUrl, { waitUntil: "networkidle" });

  // Use CDP Page.captureSnapshot — produces MHTML with all resources inlined
  const client = await context.newCDPSession(page);
  const { data } = await client.send("Page.captureSnapshot", { format: "mhtml" }) as { data: string };

  const mhtmlPath = path.join(DEBUG_DIR, `${slug}.mhtml`);
  await fs.writeFile(mhtmlPath, data, "utf-8");
  logger.info(SVC, `MHTML snapshot → ${path.basename(mhtmlPath)}  (${(data.length / 1024).toFixed(0)} KB)`);
  logger.info(SVC, `Open in browser: file:///${mhtmlPath.replace(/\\/g, "/")}`);

  await client.detach();
  await closeBrowser();
}
