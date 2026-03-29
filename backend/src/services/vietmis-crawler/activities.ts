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

import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
export type ActivityItem = {
  code:        string;   // e.g. DT260318003
  patientName: string;   // e.g. NGUYỄN THỊ PHƯƠNG CHI
  patientId:   string;   // e.g. BN260318002
  diagnosis:   string;   // e.g. Gãy mỏm trâm quay tay phải
  date:        string;   // e.g. hôm qua 17:54  |  17/3 18:49
  doctor:      string;   // e.g. Bs. Nguyễn Văn B
};

const TABS = [
  { t: "1", name: "Đơn thuốc" },
  { t: "2", name: "Phiếu CĐ CLS" },
  { t: "3", name: "Hóa đơn" },
];

/**
 * Fetch prescription activities (tab t=1) and return as structured data.
 * Called by the cron light job — does NOT print and does NOT close the browser.
 * Caller is responsible for managing browser context lifecycle.
 */
export async function fetchPrescriptionActivities(): Promise<ActivityItem[]> {
  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  const items: ActivityItem[] = await page.evaluate(async () => {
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

  await closeBrowser();
  return items;
}

export async function crawlerSnapshotActivities(): Promise<void> {
  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  const sep  = "─".repeat(72);
  const sep2 = "┄".repeat(72);

  for (const tab of TABS) {
    // Fetch the tab HTML directly from inside the browser (shares session cookies)
    const items: ActivityItem[] = await page.evaluate(async (t: string) => {
      const g = globalThis as any;  // avoid TS dom-lib errors; runs in Chromium at runtime

      const res = await g.fetch("/ajaxh.axd", {
        method:  "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body:    `action=activity&t=${t}`,
      });

      if (!res.ok) throw new Error(`ajaxh.axd returned ${res.status}`);

      const html: string = await res.text();

      // Parse the returned HTML fragment with DOMParser (available in Chromium)
      const doc = new g.DOMParser().parseFromString(html, "text/html");

      const results: any[] = [];
      doc.querySelectorAll("li.item").forEach((li: any) => {
        const code   = li.querySelector(".code")?.textContent?.trim()   ?? "";
        const nameEl = li.querySelector(".name");

        // nameEl first text node:  "PATIENT NAME (#BN123)"
        const nameRaw: string = nameEl?.childNodes[0]?.textContent?.trim() ?? "";
        const match = nameRaw.match(/^(.+?)\s*\(#(BN\S+)\)$/);

        results.push({
          code,
          patientName: match ? match[1].trim() : nameRaw,
          patientId:   match ? match[2]        : "",
          diagnosis:   nameEl?.querySelector("div")?.textContent?.trim().replace(/^-\s*/, "") ?? "",
          date:        li.querySelector(".date")?.textContent?.trim()   ?? "",
          doctor:      li.querySelector(".status")?.textContent?.trim() ?? "",
        });
      });

      return results;
    }, tab.t);

    // ── Print ───────────────────────────────────────────────────────────────
    console.log(`\n${sep}`);
    console.log(`  Các hoạt động mới nhất  ›  ${tab.name}  (${items.length} mục)`);
    console.log(sep);

    if (items.length === 0) {
      console.log("  (không có dữ liệu)");
    } else {
      for (const [i, row] of items.entries()) {
        console.log(`  ${String(i + 1).padStart(2)}.  [${row.date}]  ${row.code}  —  ${row.patientName}  (#${row.patientId})`);
        if (row.diagnosis) console.log(`        ${row.diagnosis}`);
        console.log(`        ${row.doctor}`);
        if (i < items.length - 1) console.log(`  ${sep2}`);
      }
    }

    console.log(sep);
  }

  // In headed (testing) mode, keep browser open so you can see the result
  if (!config.vietmis.headless) {
    console.log("\n[activities] headed mode — browser stays open for 60s...");
    await page.waitForTimeout(60_000);
  }

  await closeBrowser();
}
