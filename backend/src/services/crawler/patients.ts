/**
 * patients.ts — operations on the patient list page.
 *
 * Page URL: /_a1_1-117_14-plist01_2-1.html
 *
 * TODO: add list/search/export operations here.
 */

import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { config } from "../../shared/config";

const PATIENT_LIST_PATH = "/_a1_1-117_14-plist01_2-1.html";

export async function crawlerPatientList(): Promise<void> {
  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  const url = config.vietmis.baseUrl + PATIENT_LIST_PATH;
  console.log(`[patients] navigating to ${url}`);
  await page.goto(url, { waitUntil: "networkidle" });

  console.log(`[patients] landed at: ${page.url()}`);
  console.log(`[patients] title:     ${await page.title()}`);

  // TODO: add patient list operations here

  await closeBrowser();
}
