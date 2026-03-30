/**
 * run-presc-ajax-discovery-test.ts — Runtime discovery for ajaxh.axd contracts on /presc/{code}.
 *
 * Captures:
 * - network requests/responses for URLs containing "ajaxh.axd"
 * - jQuery $.post calls and payloads
 * - direct calls to __print_ if candidate DOM elements exist
 *
 * CLI:
 *   npm run test:crawler:presc:ajax-discovery
 *   npm run test:crawler:presc:ajax-discovery -- --code=DT260225004
 */

import fs from "fs/promises";
import path from "path";
import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage } from "../auth";
import { config } from "../../../shared/config";

type AjaxNetLog = {
  method: string;
  url: string;
  postData: string | null;
  status: number;
  contentType: string;
  bodySnippet: string;
};

type JQueryPostLog = {
  url: string;
  dataSummary: string;
};

type CandidateElement = {
  tag: string;
  id: string;
  className: string;
  dataV: string;
  dataT: string;
  onclick: string;
  text: string;
};

function parseArgs(): Record<string, string> {
  return Object.fromEntries(
    process.argv.slice(2).map((arg) => {
      const [key, value] = arg.replace(/^--/, "").split("=");
      return [key, value ?? "true"];
    }),
  );
}

function stamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

async function main(): Promise<void> {
  const args = parseArgs();
  const code = args.code ?? "DT260225004";

  const outDir = path.resolve("exports/debug/presc-js-cache", `${code}-${stamp()}-ajax-discovery`);
  await fs.mkdir(outDir, { recursive: true });

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  const ajaxLogs: AjaxNetLog[] = [];

  page.on("response", async (response) => {
    const url = response.url();
    if (!/ajaxh\.axd/i.test(url)) return;

    const req = response.request();
    let bodyText = "";
    try {
      bodyText = await response.text();
    } catch {}

    ajaxLogs.push({
      method: req.method(),
      url,
      postData: req.postData(),
      status: response.status(),
      contentType: response.headers()["content-type"] ?? "",
      bodySnippet: bodyText.replace(/\s+/g, " ").trim().slice(0, 400),
    });
  });

  try {
    const url = `${config.vietmis.baseUrl}/presc/${code}`;
    await page.goto(url, { waitUntil: "networkidle" });

    await page.addInitScript(() => {});

    await page.evaluate(() => {
      const w = window as unknown as {
        __debugJqPostLogs?: Array<{ url: string; dataSummary: string }>;
        jQuery?: {
          post?: (...args: unknown[]) => unknown;
        };
      };

      w.__debugJqPostLogs = [];

      if (w.jQuery && typeof w.jQuery.post === "function") {
        const originalPost = w.jQuery.post.bind(w.jQuery);
        w.jQuery.post = ((...args: unknown[]) => {
          const url = String(args[0] ?? "");
          const data = args[1];
          const dataSummary = typeof data === "string" ? data : JSON.stringify(data ?? {});
          w.__debugJqPostLogs?.push({ url, dataSummary });
          return originalPost(...args);
        }) as typeof w.jQuery.post;
      }
    });

    const candidates = await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll("[data-v], [data-t], [onclick*='__print_']"));
      return nodes.slice(0, 40).map((el) => ({
        tag: el.tagName.toLowerCase(),
        id: el.id || "",
        className: (el as HTMLElement).className || "",
        dataV: el.getAttribute("data-v") || "",
        dataT: el.getAttribute("data-t") || "",
        onclick: el.getAttribute("onclick") || "",
        text: (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80),
      }));
    });

    const triggerResult = await page.evaluate((prescCode) => {
      const w = window as unknown as {
        __print_?: (node: Element) => void;
      };

      const directNode = document.querySelector("#cmd_print, [onclick*='__print_']");
      if (directNode && typeof w.__print_ === "function") {
        w.__print_(directNode);
        return { triggered: true, mode: "existing-node" };
      }

      if (typeof w.__print_ === "function") {
        const temp = document.createElement("div");
        temp.setAttribute("data-v", prescCode);
        temp.setAttribute("data-t", "presc");
        w.__print_(temp);
        return { triggered: true, mode: "synthetic-node:data-t=presc" };
      }

      return { triggered: false, mode: "no-__print_-function" };
    }, code);

    await page.waitForTimeout(2500);

    const jqPostLogs = await page.evaluate(() => {
      const w = window as unknown as {
        __debugJqPostLogs?: Array<{ url: string; dataSummary: string }>;
      };
      return w.__debugJqPostLogs ?? [];
    });

    const report = {
      code,
      pageUrl: url,
      triggerResult,
      candidateCount: candidates.length,
      candidates: candidates as CandidateElement[],
      jqPostLogs: jqPostLogs as JQueryPostLog[],
      ajaxNetLogs: ajaxLogs,
      hints: {
        foundAjaxhRequests: ajaxLogs.length > 0,
        foundJQueryPostCalls: (jqPostLogs as JQueryPostLog[]).length > 0,
      },
    };

    await fs.writeFile(path.join(outDir, "ajax-discovery-report.json"), JSON.stringify(report, null, 2), "utf8");

    console.log("\nPrescription ajax discovery");
    console.log(`  outDir: ${outDir}`);
    console.log(`  trigger: ${safeJson(triggerResult)}`);
    console.log(`  candidate elements: ${candidates.length}`);
    console.log(`  jQuery.post logs: ${(jqPostLogs as JQueryPostLog[]).length}`);
    console.log(`  ajaxh.axd responses: ${ajaxLogs.length}`);

    if (ajaxLogs.length > 0) {
      for (const log of ajaxLogs.slice(0, 5)) {
        console.log(`  - ${log.method} ${log.url} status=${log.status}`);
        if (log.postData) console.log(`    postData=${log.postData.slice(0, 180)}`);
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
