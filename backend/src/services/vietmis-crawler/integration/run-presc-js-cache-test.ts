/**
 * run-presc-js-cache-test.ts — Cache JS assets from /presc/{code} for offline analysis.
 *
 * Purpose:
 *   Gather inline and external JavaScript from prescription detail pages and scan
 *   for hints of internal ASP.NET/AJAX data endpoints.
 *
 * CLI:
 *   npm run test:crawler:presc:js-cache
 *   npm run test:crawler:presc:js-cache -- --code=DT260225004
 */

import fs from "fs/promises";
import path from "path";
import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage } from "../auth";
import { config } from "../../../shared/config";

type ScriptRef = {
  index: number;
  src: string | null;
  inlineLength: number;
  savedFile: string;
  fetchStatus?: number;
};

type ScanHit = {
  pattern: string;
  count: number;
};

function parseArgs(): Record<string, string> {
  return Object.fromEntries(
    process.argv.slice(2).map((arg) => {
      const [key, value] = arg.replace(/^--/, "").split("=");
      return [key, value ?? "true"];
    }),
  );
}

function slugTs(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

function sanitizeFileName(input: string): string {
  return input.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function scanPatterns(text: string): ScanHit[] {
  const checks: Array<[string, RegExp]> = [
    ["__doPostBack", /__doPostBack/gi],
    ["PageMethods", /PageMethods/gi],
    ["ScriptManager", /ScriptManager/gi],
    ["WebResource.axd", /WebResource\.axd/gi],
    ["ScriptResource.axd", /ScriptResource\.axd/gi],
    [".asmx", /\.asmx/gi],
    [".ashx", /\.ashx/gi],
    ["WebMethod", /WebMethod/gi],
    ["XMLHttpRequest", /XMLHttpRequest/gi],
    ["fetch(", /fetch\s*\(/gi],
    ["$.ajax", /\$\.ajax/gi],
    ["Sys.WebForms.PageRequestManager", /Sys\.WebForms\.PageRequestManager/gi],
  ];

  return checks
    .map(([pattern, regex]) => {
      const match = text.match(regex);
      return { pattern, count: match ? match.length : 0 };
    })
    .filter((hit) => hit.count > 0)
    .sort((a, b) => b.count - a.count);
}

async function main(): Promise<void> {
  const args = parseArgs();
  const code = args.code ?? "DT260225004";

  const ts = slugTs();
  const cacheDir = path.resolve("exports/debug/presc-js-cache", `${code}-${ts}`);
  const scriptsDir = path.join(cacheDir, "scripts");
  await fs.mkdir(scriptsDir, { recursive: true });

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  try {
    const url = `${config.vietmis.baseUrl}/presc/${code}`;
    await page.goto(url, { waitUntil: "networkidle" });

    const html = await page.content();
    await fs.writeFile(path.join(cacheDir, "page.html"), html, "utf8");

    const scriptTags = await page.evaluate(() =>
      Array.from(document.querySelectorAll("script")).map((script) => ({
        src: script.getAttribute("src"),
        inline: script.textContent || "",
      })),
    );

    const scriptRefs: ScriptRef[] = [];
    const allJsChunks: string[] = [];

    for (let i = 0; i < scriptTags.length; i++) {
      const tag = scriptTags[i]!;
      if (tag.src) {
        const absUrl = new URL(tag.src, page.url()).toString();
        const response = await page.request.get(absUrl, { timeout: 30000 });
        const body = await response.text();
        const fileName = `external-${String(i + 1).padStart(2, "0")}-${sanitizeFileName(path.basename(absUrl.split("?")[0] || "script.js"))}.js`;
        await fs.writeFile(path.join(scriptsDir, fileName), body, "utf8");

        scriptRefs.push({
          index: i,
          src: absUrl,
          inlineLength: 0,
          savedFile: `scripts/${fileName}`,
          fetchStatus: response.status(),
        });
        allJsChunks.push(body);
      } else if (tag.inline.trim().length > 0) {
        const fileName = `inline-${String(i + 1).padStart(2, "0")}.js`;
        await fs.writeFile(path.join(scriptsDir, fileName), tag.inline, "utf8");

        scriptRefs.push({
          index: i,
          src: null,
          inlineLength: tag.inline.length,
          savedFile: `scripts/${fileName}`,
        });
        allJsChunks.push(tag.inline);
      }
    }

    const joinedJs = allJsChunks.join("\n\n/* ---- next script ---- */\n\n");
    await fs.writeFile(path.join(cacheDir, "all-scripts.concat.js"), joinedJs, "utf8");

    const hits = scanPatterns(joinedJs);

    const summary = {
      code,
      url,
      scriptTagCount: scriptTags.length,
      cachedScriptCount: scriptRefs.length,
      cacheDir,
      scanHits: hits,
      scriptRefs,
    };

    await fs.writeFile(path.join(cacheDir, "manifest.json"), JSON.stringify(summary, null, 2), "utf8");

    console.log("\nCached prescription JS assets:");
    console.log(`  cacheDir: ${cacheDir}`);
    console.log(`  scriptTagCount: ${summary.scriptTagCount}`);
    console.log(`  cachedScriptCount: ${summary.cachedScriptCount}`);

    if (hits.length === 0) {
      console.log("  scanHits: none");
    } else {
      console.log("  scanHits:");
      for (const hit of hits) {
        console.log(`    - ${hit.pattern}: ${hit.count}`);
      }
    }
  } finally {
    await closeBrowser();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
