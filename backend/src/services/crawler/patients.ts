/**
 * patients.ts — Scrape the full patient registry (Danh sách bệnh nhân).
 *
 * Page: /_a1_1-117_14-patient_2-1.html (124 pages × 20 rows → ~13 pages at 200/page)
 * No Excel export available on this page — HTML scrape only.
 *
 * CLI: npm run crawler -- --action=scrape-patients
 */

import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { writeXlsx } from "./xlsx-writer";
import { scrapeAllPages } from "./page-helpers";

const SVC = "patients";
const PAGE_PATH = "/_a1_1-117_14-patient_2-1.html";

export async function crawlerPatientList(): Promise<void> {
  const start = Date.now();
  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  const url = config.vietmis.baseUrl + PAGE_PATH;
  const { headers, rows } = await scrapeAllPages(page, url, SVC);

  const durationMs = Date.now() - start;
  const filepath = await writeXlsx("patients", headers, rows, {
    sourceUrl: url,
    rowCount: rows.length,
    durationMs,
    overwrite: true,
  });

  logger.info(SVC, `Done: ${rows.length} rows → ${filepath}`, { durationMs });
  await closeBrowser();
}
