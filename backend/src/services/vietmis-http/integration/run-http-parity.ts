/**
 * run-http-parity.ts — LIVE parity check: HTTP client vs browser scrape.
 *
 * Proves the browser-free VietmisClient returns byte-identical structs to the
 * existing Playwright path for the scratch codes, and that activity + list
 * pagination work without a browser. Read-only against the live site.
 *
 * Requires vietmis credentials. Run against the prod account (which is the one
 * that actually has data):
 *
 *   cd backend
 *   NODE_ENV=production \
 *   VIETMIS_SESSION_FILE=./.vietmis-session.json \
 *   npx tsx src/services/vietmis-http/integration/run-http-parity.ts
 *
 * Exits 0 when every check passes, 1 otherwise.
 */

import { getBrowserContext, closeBrowser } from "../../vietmis-crawler/browser";
import { getLoggedInPage } from "../../vietmis-crawler/auth";
import {
  parsePatientProfileHtml,
  sanitizeProfile,
} from "../../vietmis-crawler/patient-detail";
import { parsePrescDetailHtml } from "../../vietmis-crawler/prescription-detail";
import { fetchActivitiesFromPage } from "../../vietmis-crawler/activities";
import { config } from "../../../shared/config";

import { createVietmisClient } from "../index";
import { toSchemaProfile } from "../patient";
import { toTypedPrescDetail } from "../prescription";

const BN = "BN260225002";
const DT = "DT260225004";

function check(label: string, pass: boolean, detail = ""): boolean {
  console.log(`  [${pass ? "PASS" : "FAIL"}] ${label}${detail ? "  — " + detail : ""}`);
  return pass;
}

async function main(): Promise<void> {
  const base = config.vietmis.baseUrl;
  console.log(`\n=== vietmis-http parity check ===\nbase=${base}\n`);

  // ── Browser reference (login once; writes the session file) ─────────────────
  console.log("[browser] login + reference scrape…");
  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);
  const patRefHtml = await page.request.get(`${base}/patient/${BN}`).then((r) => r.text());
  const prcRefHtml = await page.request.get(`${base}/presc/${DT}`).then((r) => r.text());
  const actRef = await fetchActivitiesFromPage(page);
  await closeBrowser();

  const patRef = toSchemaProfile(sanitizeProfile(parsePatientProfileHtml(patRefHtml, BN)), BN);
  const prcRef = toTypedPrescDetail(parsePrescDetailHtml(prcRefHtml), DT);

  // ── HTTP client (reuses the cached cookie — NO browser) ─────────────────────
  console.log("[http] fetch via VietmisClient (no browser)…");
  const client = createVietmisClient();
  const patHttp = await client.getPatientProfile(BN);
  const prcHttp = await client.getPrescriptionDetail(DT);
  const actHttp = await client.getActivities(1);
  const list = await client.collectPrescriptionList({ maxPages: 2 });

  console.log("\n[results]");
  const results = [
    check("patient struct identical", JSON.stringify(patHttp) === JSON.stringify(patRef), patHttp.name),
    check("prescription struct identical", JSON.stringify(prcHttp) === JSON.stringify(prcRef), prcHttp.diagnosis),
    check(
      "activity feed matches",
      JSON.stringify(actHttp.map((a) => a.code)) === JSON.stringify(actRef.map((a) => a.code)),
      `${actHttp.length} items`,
    ),
    check("patient has data (not login page)", patHttp.name.length > 0),
    check("prescription has medicines", prcHttp.medicines.length > 0),
    check("list pagination returned rows", list.length > 0, `${list.length} rows over ≤2 pages`),
  ];

  const passed = results.every(Boolean);
  console.log(`\n${passed ? "ALL PASS ✓" : "FAILURES ✗"}\n`);
  process.exit(passed ? 0 : 1);
}

main().catch((e) => {
  console.error("parity check errored:", e);
  process.exit(1);
});
