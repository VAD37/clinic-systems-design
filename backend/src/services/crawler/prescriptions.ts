/**
 * prescriptions.ts — Scrape the Đơn thuốc (prescription) list page.
 *
 * Page: Khám bệnh › Đơn thuốc (/_a1_1-117_14-presc_2-1.html)
 *
 * HTML list columns (from site):
 *   prescriptionID | patient name | patient ID | diagnosis | revisit date | ...
 *
 * Clears date filter ("Tất Cả") so all prescriptions are included.
 * Output: backend/exports/prescriptions-{timestamp}.xlsx
 *
 * CLI: npm run crawler -- --action=scrape-prescriptions
 */

import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { writeXlsx } from "./xlsx-writer";
import { scrapeAllPages } from "./page-helpers";

const SVC = "prescriptions";
const PAGE_PATH = "/_a1_1-117_14-presc_2-1.html";

function parseArgs(): Record<string, string> {
  return Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );
}

export async function crawlerScrapePrescritions(): Promise<void> {
  const start = Date.now();
  const args = parseArgs();
  const limit = args.limit ? Number.parseInt(args.limit, 10) : null;
  if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) {
    console.error("[scrape-prescriptions] --limit must be a positive integer");
    process.exit(1);
  }

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  const url = config.vietmis.baseUrl + PAGE_PATH;
  const { headers, rows } = await scrapeAllPages(page, url, SVC);
  const outputRows = limit !== null ? rows.slice(0, limit) : rows;
  const outputName = args.output ? args.output : (limit !== null ? `prescriptions-${limit}` : "prescriptions");

  const durationMs = Date.now() - start;
  const filepath = await writeXlsx(outputName, headers, outputRows, {
    sourceUrl: url,
    rowCount: outputRows.length,
    durationMs,
    overwrite: true,
  });

  logger.info(SVC, `Done: ${outputRows.length} rows → ${filepath}`, { durationMs });
  await closeBrowser();
}
