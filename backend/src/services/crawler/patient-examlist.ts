/**
 * patient-examlist.ts — Scrape the full examination list (Danh sách BN khám).
 *
 * Page: Báo cáo › Danh sách BN khám (/_a1_1-117_14-plist01_2-1.html)
 *
 * HTML + export columns include:
 *   date | prescriptionID | patient name | patient ID | diagnosis | revisit date
 *   | phone | notes (family contact note next to phone)
 *
 * Clears date filter ("Tất Cả") for full migration.
 * Output: backend/exports/examlist-{timestamp}.xlsx
 *
 * CLI: npm run crawler -- --action=scrape-examlist
 */

import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { writeXlsx } from "./xlsx-writer";
import { scrapeAllPages } from "./page-helpers";

const SVC = "examlist";
const PAGE_PATH = "/_a1_1-117_14-plist01_2-1.html";

export async function crawlerPatientExamList(): Promise<void> {
  const start = Date.now();
  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  const url = config.vietmis.baseUrl + PAGE_PATH;
  const { headers, rows } = await scrapeAllPages(page, url, SVC);

  const durationMs = Date.now() - start;
  const filepath = await writeXlsx("examlist", headers, rows, {
    sourceUrl: url,
    rowCount: rows.length,
    durationMs,
    overwrite: true,
  });

  logger.info(SVC, `Done: ${rows.length} rows → ${filepath}`, { durationMs });
  await closeBrowser();
}
