/**
 * Crawler actions — callable from webhook or directly via CLI.
 *
 * CLI usage:
 *   npm run crawler -- --action=debug
 *   npm run crawler -- --action=export-patients
 *   npm run crawler -- --action=search --query="Nguyen Van A"
 */

import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";

const BASE_URL = config.vietmis.baseUrl;

// ── Exported actions (safe to call from webhook via runService) ───────────────

export async function crawlerDebug(): Promise<void> {
  const context = await getBrowserContext();

  const xhrLog: { method: string; url: string; status: number }[] = [];
  context.on("request",  (req) => console.log(`[network →] ${req.method()} ${req.url()}`));
  context.on("response", (res) => {
    console.log(`[network ←] ${res.status()} ${res.url()}`);
    const ct = res.headers()["content-type"] ?? "";
    if (ct.includes("json") || ct.includes("xml")) {
      xhrLog.push({ method: res.request().method(), url: res.url(), status: res.status() });
    }
  });

  const page = await getLoggedInPage(context);

  console.log("\n[crawler] ── POST-LOGIN ──────────────────────────────");
  console.log("[crawler] landed at:", page.url());
  console.log("[crawler] page title:", await page.title());

  // Dump top-level DOM nodes (id + class, depth ≤3) to map the dashboard layout
  const structure = await page.evaluate(() => {
    const lines: string[] = [];
    const queue: { el: Element; depth: number }[] = [{ el: document.body, depth: 0 }];
    while (queue.length) {
      const { el, depth } = queue.shift()!;
      if (depth > 3) continue;
      const tag = el.tagName.toLowerCase();
      const id = el.id ? `#${el.id}` : "";
      const cls = typeof el.className === "string" && el.className.trim()
        ? "." + el.className.trim().replace(/\s+/g, ".")
        : "";
      lines.push("  ".repeat(depth) + `<${tag}${id}${cls}>`);
      for (const child of Array.from(el.children)) queue.push({ el: child, depth: depth + 1 });
    }
    return lines.join("\n");
  });
  console.log("[crawler] DOM structure (depth ≤3):\n" + structure);

  // Dump XHR/JSON API calls captured during login + initial page load
  console.log("\n[crawler] XHR/JSON responses seen:");
  if (xhrLog.length === 0) console.log("  (none)");
  else xhrLog.forEach((r) => console.log(`  ${r.method} ${r.status} ${r.url}`));

  await closeBrowser();
}


// ── CLI entry (only runs when this file is executed directly) ─────────────────

const argv1 = process.argv[1]?.replace(/\\/g, "/");
if (argv1?.endsWith("crawler/index.ts") || argv1?.endsWith("crawler/index.js")) {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? true];
    }),
  );

  const action = args["action"] as string;
  console.log(`[crawler] running action: ${action}`);
  const actions: Record<string, () => Promise<void>> = {
    "debug":           crawlerDebug,
  };

  const fn = actions[action];
  if (!fn) {
    console.error(`[crawler] Unknown action: "${action}". Valid: ${Object.keys(actions).join(" | ")}`);
    process.exit(1);
  }

  fn().catch((err) => {
    console.error("[crawler] error:", err);
    process.exit(1);
  });
}
