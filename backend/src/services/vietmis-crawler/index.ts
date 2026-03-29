/**
 * Crawler — main operations redirection.
 *
 * This file is the CLI entry point and action dispatch table only.
 * No heavy logic lives here — each action is implemented in its own file.
 *
 * CLI usage:
 *   npm run crawler -- --action=debug
 *   npm run crawler -- --action=scrape-patient-details --codes=BN990000005
 *   npm run crawler -- --action=scrape-presc-details --codes=DT260323001
 *
 * Actions:
 *   debug                  → debug.ts                — headed browser, live network log
 *   snapshot-activities    → activities.ts           — scrape dashboard activities (new patient check)
 *   scout                  → scout.ts                — explore site structure (run once)
 *   probe                  → probe.ts                — deep endpoint discovery (run once)
 *   xhr-map                → xhr-map.ts              — automated XHR discovery (run once)
 *   scrape-presc-details   → prescription-detail.ts  — scrape /presc/{code} detail pages
 *   debug-presc-details    → prescription-detail.ts  — console-only debug, requires --codes=
 *   scrape-prescriptions   → prescriptions.ts        — scrape Đơn thuốc list to xlsx
 *   scrape-patient-details → patient-detail.ts       — scrape /patient/{BN...} profile pages + images
 *   debug-patient-details  → patient-detail.ts       — console-only debug (no Excel), requires --codes=
 *   debug-inspect          → debug-inspect.ts        — save screenshot+HTML+JSON for any page
 */

import { crawlerDebug }              from "./debug";
import { crawlerDebugInspect, crawlerSnapshotPage } from "./debug-inspect";
import { crawlerSnapshotActivities } from "./activities";
import { crawlerScout }              from "./scout";
import { crawlerProbe }              from "./probe";
import { crawlerXhrMap }             from "./xhr-map";
import { crawlerPrescriptionDetail, crawlerPrescriptionDetailDebug } from "./prescription-detail";
import { crawlerScrapePrescritions } from "./prescriptions";
import { crawlerPatientDetail, crawlerPatientDetailDebug } from "./patient-detail";
import { crawlerMigratePatients }      from "./migrate-patients";
import { crawlerMigratePrescriptions } from "./migrate-prescriptions";
import { crawlerRefreshPatients }      from "./refresh-patients";

// ── Action dispatch ───────────────────────────────────────────────────────────

const actions: Record<string, () => Promise<void>> = {
  "debug":                  crawlerDebug,
  "snapshot-activities":    crawlerSnapshotActivities,
  "scout":                  crawlerScout,
  "probe":                  crawlerProbe,
  "xhr-map":                crawlerXhrMap,
  "scrape-presc-details":   crawlerPrescriptionDetail,
  "debug-presc-details":    crawlerPrescriptionDetailDebug,
  "scrape-prescriptions":   crawlerScrapePrescritions,
  "scrape-patient-details": crawlerPatientDetail,
  "debug-patient-details":  crawlerPatientDetailDebug,
  "debug-inspect":          crawlerDebugInspect,
  "snapshot-page":          crawlerSnapshotPage,
  "migrate-patients":       crawlerMigratePatients,
  "migrate-prescriptions":  crawlerMigratePrescriptions,
  "refresh-patients":       crawlerRefreshPatients,
};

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
