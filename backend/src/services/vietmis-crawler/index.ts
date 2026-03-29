/**
 * Crawler — main operations redirection.
 *
 * This file is the CLI entry point and action dispatch table only.
 * No heavy logic lives here — each action is implemented in its own file.
 *
 * CLI usage:
 *   npm run crawler -- --action=debug
 *   npm run crawler -- --action=migrate-patients --limit=100
 *   npm run crawler -- --action=migrate-prescriptions
 *   npm run crawler -- --action=refresh-patients --days=7
 *   npm run crawler -- --action=debug-patient-details --codes=BN990000005
 *   npm run crawler -- --action=debug-presc-details --codes=DT260323001
 *
 * Actions:
 *   debug                  → debug.ts                — headed browser, live network log
 *   snapshot-activities    → activities.ts           — scrape dashboard activities (new patient check)
 *   scout                  → scout.ts                — explore site structure (run once)
 *   probe                  → probe.ts                — deep endpoint discovery (run once)
 *   xhr-map                → xhr-map.ts              — automated XHR discovery (run once)
 *   debug-presc-details    → prescription-detail.ts  — console-only debug, requires --codes=
 *   debug-patient-details  → patient-detail.ts       — console-only debug (no Excel), requires --codes=
 *   debug-inspect          → debug-inspect.ts        — save screenshot+HTML+JSON for any page
 *   snapshot-page          → debug-inspect.ts        — save snapshot of a page
 *   migrate-patients       → db-sync/import.ts       — scrape all patients + upsert to DB
 *   migrate-prescriptions  → db-sync/import.ts       — scrape all prescriptions + upsert to DB
 *   refresh-patients       → db-sync/import.ts       — incremental refresh (recent N days)
 *
 * Removed actions (Excel-only, no longer supported):
 *   scrape-patient-details → see integration/run-patient-report.ts
 *   scrape-prescriptions   → (Excel export removed)
 *   scrape-presc-details   → (Excel export removed)
 */

import { crawlerDebug }              from "./debug";
import { crawlerDebugInspect, crawlerSnapshotPage } from "./debug-inspect";
import { fetchPrescriptionActivities } from "./activities";
import { crawlerScout }              from "./scout";
import { crawlerProbe }              from "./probe";
import { crawlerXhrMap }             from "./xhr-map";
import { crawlerPrescriptionDetailDebug } from "./prescription-detail";
import { crawlerPatientDetailDebug } from "./patient-detail";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { runService }                from "../../shared/runner";
import { importPatients, importPrescriptions, refreshPatients, collectBnCodes } from "../db-sync/import";

// ── Helpers ────────────────────────────────────────────────────────────────────

function parseArgv(): Record<string, string | true> {
  return Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? true];
    }),
  );
}

// ── Inline action handlers ─────────────────────────────────────────────────────

async function crawlerSnapshotActivities(): Promise<void> {
  const items = await fetchPrescriptionActivities();
  console.log("[snapshot-activities] items:", JSON.stringify(items, null, 2));
}

async function migratePatients(): Promise<void> {
  const argv = parseArgv();
  await runService("import-patients", async () => {
    const limit  = parseInt(argv["limit"] as string ?? "0", 10) || undefined;
    const codes  = typeof argv["codes"] === "string" ? argv["codes"].split(",") : null;
    const ctx    = await getBrowserContext();
    const page   = await getLoggedInPage(ctx);
    const allCodes = codes ?? await collectBnCodes(page, limit ?? 9999);
    const summary  = await importPatients(page, ctx, allCodes);
    await closeBrowser();
    console.log(`Done: ${summary.passed}/${summary.total} patients imported`);
  });
}

async function migratePrescriptions(): Promise<void> {
  await runService("import-prescriptions", async () => {
    const ctx   = await getBrowserContext();
    const page  = await getLoggedInPage(ctx);
    const summary = await importPrescriptions(page, "all");
    await closeBrowser();
    console.log(`Done: ${summary.passed}/${summary.total} prescriptions imported`);
  });
}

async function doRefreshPatients(): Promise<void> {
  const argv = parseArgv();
  await runService("refresh-patients", async () => {
    const days  = parseInt(argv["days"] as string ?? "7", 10);
    const ctx   = await getBrowserContext();
    const page  = await getLoggedInPage(ctx);
    const summary = await refreshPatients(page, ctx, days);
    await closeBrowser();
    console.log(`Done: ${summary.passed}/${summary.total} patients refreshed`);
  });
}

// ── Action dispatch ───────────────────────────────────────────────────────────

const actions: Record<string, () => Promise<void>> = {
  "debug":                  crawlerDebug,
  "snapshot-activities":    crawlerSnapshotActivities,
  "scout":                  crawlerScout,
  "probe":                  crawlerProbe,
  "xhr-map":                crawlerXhrMap,
  "debug-presc-details":    crawlerPrescriptionDetailDebug,
  "debug-patient-details":  crawlerPatientDetailDebug,
  "debug-inspect":          crawlerDebugInspect,
  "snapshot-page":          crawlerSnapshotPage,
  "migrate-patients":       migratePatients,
  "migrate-prescriptions":  migratePrescriptions,
  "refresh-patients":       doRefreshPatients,
  // scrape-patient-details → see integration/run-patient-report.ts
  // scrape-prescriptions   → Excel export removed
  // scrape-presc-details   → Excel export removed
};

// ── CLI entry (only runs when this file is executed directly) ─────────────────

const argv1 = process.argv[1]?.replace(/\\/g, "/");
if (argv1?.endsWith("crawler/index.ts") || argv1?.endsWith("crawler/index.js")) {
  const args = parseArgv();

  const action = args["action"] as string;
  console.log(`[crawler] running action: ${action}`);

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

// ── Exports for external callers (e.g. zalo/webhook.ts) ──────────────────────
export { crawlerDebug };
