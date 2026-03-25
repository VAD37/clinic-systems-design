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

export async function crawlerScrapePrescritions(): Promise<void> {
  const start = Date.now();
  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  const url = config.vietmis.baseUrl + PAGE_PATH;
  const { headers, rows } = await scrapeAllPages(page, url, SVC);

  const durationMs = Date.now() - start;
  const filepath = await writeXlsx("prescriptions", headers, rows, {
    sourceUrl: url,
    rowCount: rows.length,
    durationMs,
    overwrite: true,
  });

  logger.info(SVC, `Done: ${rows.length} rows → ${filepath}`, { durationMs });
  await closeBrowser();
}
