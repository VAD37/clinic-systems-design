/**
 * @ai-generated
 * Author intent: explore vietmis.vn website structure, take screenshots of every view
 * of interest, and write a human-readable findings doc so the crawler spec can be written.
 * Run: npm run crawler -- --action=scout
 * Plan: Sub-project A — DB Infrastructure + Playwright Scout (2026-03-21)
 *
 * IMPORTANT: This runs headed (visible browser) so you can watch it work.
 * Set CRAWLER_HEADLESS=false in .env (or it defaults to headed for scout).
 */

import fs   from "fs/promises";
import path from "path";
import type { Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser.js";
import { getLoggedInPage }                 from "./auth.js";
import { config }                          from "../../shared/config.js";

// ── Output paths ────────────────────────────────────────────────────────────
// Resolve from repo root (one level above backend/)
const REPO_ROOT     = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../../../");
const DOCS_AGENTS   = path.join(REPO_ROOT, "docs", "agents");
const DATE_STR      = new Date().toISOString().slice(0, 10);
const SCREENSHOT_DIR = path.join(DOCS_AGENTS, "screenshots", DATE_STR);
const FINDINGS_PATH  = path.join(DOCS_AGENTS, "vietmis-site-findings.md");

// ── Types ────────────────────────────────────────────────────────────────────

interface ViewFindings {
  name:       string;
  url:        string;
  screenshot: string;           // relative path from DOCS_AGENTS
  headings:   string[];
  buttons:    string[];
  tableHeaders: string[][];     // one array per table found
  notes:      string[];
  error?:     string;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function screenshot(page: Page, name: string): Promise<string> {
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true });
  const filename = `${name.replace(/[^a-z0-9-]/gi, "_")}.png`;
  const fullPath = path.join(SCREENSHOT_DIR, filename);
  await page.screenshot({ path: fullPath, fullPage: false });
  return path.join("screenshots", DATE_STR, filename);
}

async function extractPageInfo(page: Page): Promise<{
  headings: string[];
  buttons: string[];
  tableHeaders: string[][];
}> {
  return page.evaluate(() => {
    const text = (el: Element) => el.textContent?.trim().replace(/\s+/g, " ") ?? "";

    const headings = Array.from(document.querySelectorAll("h1,h2,h3,h4,.panel-title,.box-title"))
      .map(text)
      .filter(Boolean)
      .slice(0, 20);

    const buttons = Array.from(document.querySelectorAll("button,a.btn,[class*='btn']"))
      .map(text)
      .filter((t) => t.length > 0 && t.length < 60)
      .filter((v, i, a) => a.indexOf(v) === i)   // dedupe
      .slice(0, 30);

    const tableHeaders: string[][] = Array.from(document.querySelectorAll("table"))
      .slice(0, 5)
      .map((table) =>
        Array.from(table.querySelectorAll("th,thead td"))
          .map(text)
          .filter(Boolean)
      )
      .filter((headers) => headers.length > 0);

    return { headings, buttons, tableHeaders };
  });
}

/** Navigate to a URL or click a selector, then wait for load. */
async function navTo(page: Page, target: string | null, description: string): Promise<boolean> {
  try {
    if (target?.startsWith("http") || target?.startsWith("/")) {
      const url = target.startsWith("/") ? `${config.vietmis.baseUrl}${target}` : target;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
    } else if (target) {
      await page.locator(target).first().click({ timeout: 10_000 });
      await page.waitForLoadState("domcontentloaded");
    }
    await page.waitForTimeout(1_000);   // let any JS settle
    console.log(`[scout] navigated to: ${description} → ${page.url()}`);
    return true;
  } catch (err: unknown) {
    console.warn(`[scout] could not navigate to ${description}:`, (err as Error).message);
    return false;
  }
}

// ── View explorers ───────────────────────────────────────────────────────────

async function exploreDashboard(page: Page): Promise<ViewFindings> {
  const findings: ViewFindings = {
    name:         "Dashboard (home)",
    url:          page.url(),
    screenshot:   "",
    headings:     [],
    buttons:      [],
    tableHeaders: [],
    notes:        [],
  };

  try {
    // capture the "Các hoạt động mới nhất" activity box
    const activityBox = page.locator("text=Các hoạt động mới nhất").first();
    const activityCount = await activityBox.count();
    if (activityCount > 0) {
      findings.notes.push("Found 'Các hoạt động mới nhất' activity box ✓");

      // extract visible rows: patient names + timestamps
      const rows = await page.evaluate(() => {
        const box = Array.from(document.querySelectorAll("*")).find((el) =>
          el.textContent?.includes("Các hoạt động mới nhất")
        );
        if (!box) return [];
        return Array.from(box.querySelectorAll("tr, li, .activity-item, [class*='row']"))
          .slice(0, 10)
          .map((el) => el.textContent?.trim().replace(/\s+/g, " ").slice(0, 120) ?? "")
          .filter(Boolean);
      });
      if (rows.length > 0) {
        findings.notes.push(`Activity rows sample (${rows.length}):`);
        rows.forEach((r) => findings.notes.push("  " + r));
      } else {
        findings.notes.push("Activity box found but could not extract rows — inspect selector manually");
      }
    } else {
      findings.notes.push("WARNING: 'Các hoạt động mới nhất' box NOT found — selector may differ");
    }

    const info = await extractPageInfo(page);
    findings.headings     = info.headings;
    findings.buttons      = info.buttons;
    findings.tableHeaders = info.tableHeaders;
    findings.screenshot   = await screenshot(page, "01-dashboard");
    findings.url          = page.url();
  } catch (err: unknown) {
    findings.error = (err as Error).message;
  }

  return findings;
}

async function exploreMedicineOrders(page: Page): Promise<ViewFindings> {
  const findings: ViewFindings = {
    name:         "Medicine Orders (Khám Bệnh → Đơn Thuốc)",
    url:          "",
    screenshot:   "",
    headings:     [],
    buttons:      [],
    tableHeaders: [],
    notes:        [],
  };

  try {
    // Try known nav link text — DOM site uses Vietnamese menu text
    const khamBenh = 'a:has-text("Khám Bệnh"), a:has-text("Khám bệnh")';
    const clicked = await navTo(page, khamBenh, "Khám Bệnh menu");
    if (!clicked) {
      findings.notes.push("WARNING: Could not find 'Khám Bệnh' menu link");
    }

    // Look for Đơn Thuốc sub-menu
    await page.waitForTimeout(500);
    const donThuoc = 'a:has-text("Đơn Thuốc"), a:has-text("Đơn thuốc")';
    await navTo(page, donThuoc, "Đơn Thuốc submenu");

    findings.url = page.url();
    const info = await extractPageInfo(page);
    findings.headings     = info.headings;
    findings.buttons      = info.buttons;
    findings.tableHeaders = info.tableHeaders;

    // Note Excel export and Xem buttons specifically
    const hasExcel = findings.buttons.some((b) => b.toLowerCase().includes("excel") || b.toLowerCase().includes("xuất"));
    const hasXem   = findings.buttons.some((b) => b.toLowerCase().includes("xem"));
    findings.notes.push(`Excel export button: ${hasExcel ? "FOUND ✓" : "NOT found (check screenshot)"}`);
    findings.notes.push(`'Xem' row detail button: ${hasXem ? "FOUND ✓" : "NOT found (check screenshot)"}`);

    // Try calendar/date filter selector
    const calendarCount = await page.locator("input[type=date], .datepicker, [class*=calendar]").count();
    findings.notes.push(`Calendar/date filter elements: ${calendarCount}`);

    findings.screenshot = await screenshot(page, "02-medicine-orders");
  } catch (err: unknown) {
    findings.error = (err as Error).message;
    findings.url   = page.url();
    findings.screenshot = await screenshot(page, "02-medicine-orders-error").catch(() => "");
  }

  return findings;
}

async function exploreMedicineDetail(page: Page): Promise<ViewFindings> {
  const findings: ViewFindings = {
    name:         "Medicine Detail (click Xem on first row)",
    url:          "",
    screenshot:   "",
    headings:     [],
    buttons:      [],
    tableHeaders: [],
    notes:        [],
  };

  try {
    const xemBtn = 'button:has-text("Xem"), a:has-text("Xem")';
    const xemCount = await page.locator(xemBtn).count();
    if (xemCount === 0) {
      findings.notes.push("No 'Xem' button found on medicine orders page — skipping detail view");
      return findings;
    }

    await page.locator(xemBtn).first().click({ timeout: 10_000 });
    await page.waitForLoadState("domcontentloaded");
    await page.waitForTimeout(1_000);

    findings.url = page.url();
    const info = await extractPageInfo(page);
    findings.headings     = info.headings;
    findings.buttons      = info.buttons;
    findings.tableHeaders = info.tableHeaders;

    // Extract all visible text fields to understand what's in a medicine order
    const fields = await page.evaluate(() =>
      Array.from(document.querySelectorAll("label, th, .field-label, [class*='label']"))
        .map((el) => el.textContent?.trim().replace(/\s+/g, " ") ?? "")
        .filter((t) => t.length > 1 && t.length < 80)
        .filter((v, i, a) => a.indexOf(v) === i)
        .slice(0, 40)
    );
    if (fields.length > 0) {
      findings.notes.push("Fields found in medicine detail view:");
      fields.forEach((f) => findings.notes.push("  " + f));
    }

    findings.screenshot = await screenshot(page, "03-medicine-detail");
    await page.goBack();
    await page.waitForLoadState("domcontentloaded");
  } catch (err: unknown) {
    findings.error = (err as Error).message;
    findings.url   = page.url();
    findings.screenshot = await screenshot(page, "03-medicine-detail-error").catch(() => "");
  }

  return findings;
}

async function explorePatientVisitReport(page: Page): Promise<ViewFindings> {
  const findings: ViewFindings = {
    name:         "Patient Visit Report (Báo Cáo → Danh sách Bệnh Nhân Khám)",
    url:          "",
    screenshot:   "",
    headings:     [],
    buttons:      [],
    tableHeaders: [],
    notes:        [],
  };

  try {
    const baoLao = 'a:has-text("Báo Cáo"), a:has-text("Báo cáo")';
    await navTo(page, baoLao, "Báo Cáo menu");
    await page.waitForTimeout(500);

    const dsBenhNhanKham = 'a:has-text("Danh sách Bệnh Nhân Khám"), a:has-text("Danh Sách Bệnh Nhân Khám")';
    await navTo(page, dsBenhNhanKham, "Danh sách Bệnh Nhân Khám");

    findings.url = page.url();
    const info = await extractPageInfo(page);
    findings.headings     = info.headings;
    findings.buttons      = info.buttons;
    findings.tableHeaders = info.tableHeaders;

    // Date filter controls
    const dateInputs = await page.locator("input[type=date], .datepicker, [class*=date]").count();
    findings.notes.push(`Date filter controls found: ${dateInputs}`);

    findings.screenshot = await screenshot(page, "04-patient-visit-report");
  } catch (err: unknown) {
    findings.error = (err as Error).message;
    findings.url   = page.url();
    findings.screenshot = await screenshot(page, "04-patient-visit-report-error").catch(() => "");
  }

  return findings;
}

async function explorePatientList(page: Page): Promise<ViewFindings> {
  const findings: ViewFindings = {
    name:         "Patient List — phone + patient ID (Danh sách Bệnh Nhân)",
    url:          "",
    screenshot:   "",
    headings:     [],
    buttons:      [],
    tableHeaders: [],
    notes:        [],
  };

  try {
    const dsBtn = 'a:has-text("Danh sách Bệnh Nhân"), a:has-text("Danh Sách Bệnh Nhân"), a[href*="plist"]';
    await navTo(page, dsBtn, "Danh sách Bệnh Nhân");

    findings.url = page.url();
    const info = await extractPageInfo(page);
    findings.headings     = info.headings;
    findings.buttons      = info.buttons;
    findings.tableHeaders = info.tableHeaders;

    // Key data: look for phone number and patient ID columns
    const allHeaders = findings.tableHeaders.flat().map((h) => h.toLowerCase());
    const hasPhone     = allHeaders.some((h) => h.includes("điện thoại") || h.includes("phone") || h.includes("sdt"));
    const hasPatientId = allHeaders.some((h) => h.includes("mã") || h.includes("id") || h.includes("bệnh nhân"));
    findings.notes.push(`Phone number column detected: ${hasPhone ? "YES ✓" : "NOT found — check screenshot"}`);
    findings.notes.push(`Patient ID column detected: ${hasPatientId ? "YES ✓" : "NOT found — check screenshot"}`);

    // Look for incremental crawl signals: any ID sequence or date columns
    const hasDateCol = allHeaders.some((h) => h.includes("ngày") || h.includes("date") || h.includes("thời gian"));
    findings.notes.push(`Date/time column for incremental crawl: ${hasDateCol ? "YES ✓" : "NOT found"}`);

    // Sample first row to understand data shape
    const firstRow = await page.evaluate(() => {
      const row = document.querySelector("table tbody tr");
      if (!row) return null;
      return Array.from(row.querySelectorAll("td"))
        .map((td) => td.textContent?.trim().replace(/\s+/g, " ").slice(0, 50) ?? "")
        .filter(Boolean);
    });
    if (firstRow) {
      findings.notes.push("First table row sample: " + firstRow.join(" | "));
    }

    findings.screenshot = await screenshot(page, "05-patient-list");
  } catch (err: unknown) {
    findings.error = (err as Error).message;
    findings.url   = page.url();
    findings.screenshot = await screenshot(page, "05-patient-list-error").catch(() => "");
  }

  return findings;
}

// ── Report writer ─────────────────────────────────────────────────────────────

async function writeFindings(views: ViewFindings[]): Promise<void> {
  await fs.mkdir(DOCS_AGENTS, { recursive: true });

  const lines: string[] = [
    "# Vietmis Site Structure — Scout Findings",
    `Date: ${new Date().toISOString().slice(0, 16).replace("T", " ")} (UTC)`,
    `Scout: headed Playwright, authenticated session`,
    `Target: ${config.vietmis.baseUrl}`,
    "",
    "---",
    "",
    "## Summary",
    "",
    `${views.length} views explored. Screenshots in \`docs/agents/screenshots/${DATE_STR}/\`.`,
    "",
  ];

  for (const v of views) {
    lines.push(`## ${v.name}`);
    lines.push(`**URL**: \`${v.url}\``);
    if (v.error) lines.push(`**ERROR**: ${v.error}`);
    if (v.screenshot) lines.push(`**Screenshot**: \`${v.screenshot}\``);
    lines.push("");

    if (v.headings.length > 0) {
      lines.push("### Headings found");
      v.headings.forEach((h) => lines.push(`- ${h}`));
      lines.push("");
    }

    if (v.tableHeaders.length > 0) {
      lines.push("### Table columns found");
      v.tableHeaders.forEach((headers, i) => {
        lines.push(`**Table ${i + 1}**: ${headers.join(" | ")}`);
      });
      lines.push("");
    }

    if (v.buttons.length > 0) {
      lines.push("### Buttons / actions");
      lines.push(v.buttons.map((b) => `\`${b}\``).join(", "));
      lines.push("");
    }

    if (v.notes.length > 0) {
      lines.push("### Notes");
      v.notes.forEach((n) => lines.push(n));
      lines.push("");
    }

    lines.push("---", "");
  }

  lines.push(
    "## Strategic Tables for Crawling",
    "",
    "### Table 1: Patient List (phone + patient ID)",
    "→ Needed to link patients to Zalo contacts via phone number.",
    "→ Patient ID (Mã bệnh nhân) is the join key for all other tables.",
    "→ See findings above for exact column names.",
    "",
    "### Table 2: Medicine/Activity Table (Đơn Thuốc)",
    "→ Contains: medicine orders, reappointment dates, doctor diagnostics.",
    "→ 'Xem' button on each row opens the full order detail.",
    "→ Excel export available for bulk download.",
    "",
    "## Recommended Crawl Strategy",
    "",
    "1. **Patient list first**: fetch all patients (phone + ID). Store in DB.",
    "2. **Activities incremental**: crawl Đơn Thuốc by date — check if a date filter exists for daily crawl.",
    "3. **New patient detection**: compare patient IDs — new IDs = new patients added.",
    "4. **Change detection**: check if medicine orders have sequential IDs or a 'last modified' column.",
    "",
    "> Update this file after the crawler spec is written.",
  );

  await fs.writeFile(FINDINGS_PATH, lines.join("\n"), "utf-8");
  console.log(`[scout] findings written to: ${FINDINGS_PATH}`);
}

// ── Main ──────────────────────────────────────────────────────────────────────

export async function crawlerScout(): Promise<void> {
  console.log("[scout] starting website structure exploration...");
  console.log("[scout] browser will open visibly — watch it navigate the site");

  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  const results: ViewFindings[] = [];

  // Each explore function is independent — one failure doesn't stop the rest
  results.push(await exploreDashboard(page));
  results.push(await exploreMedicineOrders(page));
  results.push(await exploreMedicineDetail(page));
  results.push(await explorePatientVisitReport(page));
  results.push(await explorePatientList(page));

  await closeBrowser();
  await writeFindings(results);

  // Summary
  const errored = results.filter((r) => r.error);
  console.log(`\n[scout] Done. ${results.length} views explored, ${errored.length} errors.`);
  if (errored.length > 0) {
    console.log("[scout] Views with errors (check screenshots):");
    errored.forEach((r) => console.log(`  - ${r.name}: ${r.error}`));
  }
  console.log(`[scout] findings: ${FINDINGS_PATH}`);
}
