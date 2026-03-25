/**
 * excel-export.ts — Download Excel exports from vietmis.vn.
 *
 * Strategy per entity:
 *   1. Try the site's "Xuất ra Excel" button (20s timeout)
 *   2. On timeout or error → fallback to HTML page-by-page scrape (always works)
 *
 * Each entity writes its output immediately on success — no batch wait.
 *
 * DEPRECATED: Excel export is unreliable (empty files, timeouts on large tables).
 * Prefer the focused HTML scrapers: scrape-prescriptions, scrape-examlist, etc.
 * This file is kept for ad-hoc use on smaller entities.
 *
 * CLI:
 *   npm run crawler -- --action=excel-export --target=all
 *   npm run crawler -- --action=excel-export --target=drugs
 */

import fs from "fs/promises";
import path from "path";
import type { Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { writeXlsx, parseHtmlTable, decodeExportBuffer, isHtmlContent } from "./xlsx-writer";
import { scrapeAllPages } from "./page-helpers";

const SVC = "excel-export";
const EXPORTS_DIR = path.resolve("exports");

// ── Entity configuration ───────────────────────────────────────────────────────

interface BaseEntity {
  name: string;
  pageUrl: string;
}

interface ButtonDownloadEntity extends BaseEntity {
  method: "button-download";
  buttonText: string;
}

interface AjaxFetchEntity extends BaseEntity {
  method: "ajax-then-fetch";
  ajax: { qtype: number; dt: number; extraParams?: string };
}

type ExportEntity = ButtonDownloadEntity | AjaxFetchEntity;

const ENTITIES: ExportEntity[] = [
  { name: "drugs",            pageUrl: "/_a1_1-117_14-drugadm_2-1.html",          method: "button-download", buttonText: "Xuất ra Excel" },
  { name: "services-in-presc",pageUrl: "/_a1_1-117_14-xutri_2-1.html",            method: "button-download", buttonText: "Xuất ra Excel" },
  { name: "drug-stats",       pageUrl: "/_a1_1-117_14-druglist01_2-1.html",        method: "button-download", buttonText: "Xuất ra Excel" },
  { name: "service-stats",    pageUrl: "/_a1_1-117_14-srvlist01_2-1.html",         method: "button-download", buttonText: "Xuất ra Excel" },
  { name: "receipts",         pageUrl: "/_a1_1-117_14-rvoucher_2-1.html",          method: "ajax-then-fetch", ajax: { qtype: 67, dt: 7, extraParams: "fname=L_Code&fval=" } },
  { name: "expenses",         pageUrl: "/_a1_1-117_14-pvoucher_2-1.html",          method: "ajax-then-fetch", ajax: { qtype: 68, dt: 7, extraParams: "fname=L_Code&fval=" } },
  { name: "drug-batches",     pageUrl: "/_a1_1-117_14-dblock_2-1.html",            method: "ajax-then-fetch", ajax: { qtype: 58, dt: 7, extraParams: "fname=Drug_Name&fval=" } },
  { name: "khoan-muc",        pageUrl: "/_a1_1-117_14-statistic_6-2_2-1.html",     method: "ajax-then-fetch", ajax: { qtype: 2,  dt: 4 } },
  { name: "thong-ke-cls",     pageUrl: "/_a1_1-117_14-statistic_6-54_2-1.html",    method: "ajax-then-fetch", ajax: { qtype: 54, dt: 4, extraParams: "a=" } },
  { name: "nhap-xuat-ton",    pageUrl: "/_a1_1-117_14-statistic_6-56_2-1.html",    method: "ajax-then-fetch", ajax: { qtype: 56, dt: 4 } },
];

// ── Date helpers ───────────────────────────────────────────────────────────────

function formatAjaxDate(d: Date): string {
  return `${d.getFullYear()}_${d.getMonth() + 1}_${d.getDate()}`;
}

// ── Export capture ─────────────────────────────────────────────────────────────

/** Pattern A: click button → intercept file download (20s timeout) */
async function captureButtonDownload(page: Page, buttonText: string): Promise<Buffer> {
  let element = page.getByRole("button", { name: buttonText }).first();
  if ((await element.count()) === 0) {
    element = page.locator(`input[value*="${buttonText}"]`).first();
  }
  if ((await element.count()) === 0) {
    throw new Error(`Button "${buttonText}" not found`);
  }

  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 20_000 }),
    element.click(),
  ]);

  const dlPath = await download.path();
  if (!dlPath) throw new Error("Download path is null");
  return fs.readFile(dlPath);
}

/** Pattern B: POST /ajaxh.axd exportlog → fetch /Pages/Export.aspx (full date range) */
async function captureAjaxExport(
  page: Page,
  ajax: AjaxFetchEntity["ajax"],
): Promise<Buffer> {
  const d1 = formatAjaxDate(new Date(2000, 0, 1));
  const d2 = formatAjaxDate(new Date());

  const base64 = await page.evaluate(
    async (p: { qtype: number; dt: number; d1: string; d2: string; extraParams?: string }) => {
      const g = globalThis as any;

      let body = `action=exportlog&qtype=${p.qtype}&d1=${p.d1}&d2=${p.d2}&dt=${p.dt}`;
      if (p.extraParams) body += `&${p.extraParams}`;

      const prep = await g.fetch("/ajaxh.axd", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      if (!prep.ok) throw new Error(`exportlog ${prep.status}`);

      const resp = await g.fetch("/Pages/Export.aspx");
      if (!resp.ok) throw new Error(`Export.aspx ${resp.status}`);

      const blob = await resp.blob();
      return new Promise<string>((resolve, reject) => {
        const r = new g.FileReader();
        r.onerror = () => reject(new Error("FileReader failed"));
        r.onload = () => resolve((r.result as string).split(",")[1]);
        r.readAsDataURL(blob);
      });
    },
    { ...ajax, d1, d2 },
  );

  return Buffer.from(base64, "base64");
}

// ── Write buffer to file ───────────────────────────────────────────────────────

async function writeBuffer(name: string, url: string, buffer: Buffer, durationMs: number): Promise<void> {
  if (isHtmlContent(buffer)) {
    const htmlStr = decodeExportBuffer(buffer);
    const { headers, rows } = parseHtmlTable(htmlStr);

    if (rows.length === 0) {
      logger.warn(SVC, `${name}: HTML-as-xls parsed 0 rows — saving debug copy`);
      await fs.mkdir(EXPORTS_DIR, { recursive: true });
      await fs.writeFile(path.join(EXPORTS_DIR, `${name}-debug.html`), htmlStr);
      return;
    }

    const filepath = await writeXlsx(name, headers, rows, { sourceUrl: url, rowCount: rows.length, durationMs });
    logger.info(SVC, `${name}: HTML→xlsx ${rows.length} rows → ${path.basename(filepath)}`, { durationMs });
  } else {
    await fs.mkdir(EXPORTS_DIR, { recursive: true });
    const now = new Date();
    const ts = `${now.getFullYear()}${String(now.getMonth()+1).padStart(2,"0")}${String(now.getDate()).padStart(2,"0")}-${String(now.getHours()).padStart(2,"0")}${String(now.getMinutes()).padStart(2,"0")}`;
    const rawPath = path.join(EXPORTS_DIR, `${name}-${ts}.xls`);
    await fs.writeFile(rawPath, buffer);
    logger.info(SVC, `${name}: binary .xls ${buffer.length}b → ${path.basename(rawPath)}`, { durationMs });
  }
}

// ── Process a single entity ────────────────────────────────────────────────────

async function exportEntity(page: Page, entity: ExportEntity): Promise<void> {
  const start = Date.now();
  const url = config.vietmis.baseUrl + entity.pageUrl;

  logger.info(SVC, `→ ${entity.name} (Excel attempt)`);
  await page.goto(url, { waitUntil: "networkidle" });

  try {
    let buffer: Buffer;

    if (entity.method === "ajax-then-fetch") {
      buffer = await captureAjaxExport(page, entity.ajax);
    } else {
      buffer = await captureButtonDownload(page, entity.buttonText);
    }

    await writeBuffer(entity.name, url, buffer, Date.now() - start);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn(SVC, `${entity.name}: Excel failed (${reason}) — falling back to HTML scrape`);

    // HTML fallback: scrape all pages directly
    const { headers, rows } = await scrapeAllPages(page, url, SVC);
    if (rows.length === 0) {
      logger.warn(SVC, `${entity.name}: HTML fallback also returned 0 rows`);
      return;
    }

    const filepath = await writeXlsx(
      entity.name,
      headers,
      rows,
      { sourceUrl: url, rowCount: rows.length, durationMs: Date.now() - start },
    );
    logger.info(SVC, `${entity.name}: HTML fallback ${rows.length} rows → ${path.basename(filepath)}`);
  }
}

// ── Main ───────────────────────────────────────────────────────────────────────

export async function crawlerExcelExport(): Promise<void> {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );

  const target = (args.target as string) || "all";
  const entities = target === "all" ? ENTITIES : ENTITIES.filter((e) => e.name === target);

  if (entities.length === 0) {
    console.error(`[${SVC}] Unknown target: "${target}". Valid: ${ENTITIES.map((e) => e.name).join(", ")}`);
    return;
  }

  logger.info(SVC, `Starting: ${entities.length} entities`);

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  let succeeded = 0;
  let failed = 0;

  for (const entity of entities) {
    try {
      await exportEntity(page, entity);
      succeeded++;
    } catch (err) {
      failed++;
      logger.error(SVC, `FAILED: ${entity.name}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  logger.info(SVC, `Done. ${succeeded} ok, ${failed} failed.`);
  await closeBrowser();
}
