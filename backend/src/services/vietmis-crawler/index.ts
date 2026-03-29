/**
 * vietmis-crawler — CLI entry point for debug and discovery actions.
 *
 * This module is a PURE SCRAPER — it only reads from vietmis.vn and returns
 * typed data. It has zero knowledge of databases, MinIO, or sync operations.
 *
 * For migration and refresh operations, use:
 *   npm run migrate -- --action=migrate-patients
 *   (see backend/src/services/crawler/index.ts)
 *
 * CLI usage:
 *   npm run crawler -- --action=debug
 *   npm run crawler -- --action=debug-patient-details --codes=BN260225002
 *   npm run crawler -- --action=debug-presc-details --codes=DT260225004
 *   npm run crawler -- --action=debug-inspect [--path=/_a1_...]
 *
 * Actions:
 *   debug                  → debug.ts          — headed browser, live network log
 *   snapshot-activities    → activities.ts     — scrape dashboard activities
 *   scout                  → scout.ts          — explore site structure (run once)
 *   probe                  → probe.ts          — deep endpoint discovery (run once)
 *   xhr-map                → xhr-map.ts        — XHR endpoint discovery (run once)
 *   debug-presc-details    → prescription-detail.ts — console-only debug
 *   debug-patient-details  → patient-detail.ts — console-only debug
 *   debug-inspect          → debug-inspect.ts  — screenshot + HTML + JSON snapshot
 *   snapshot-page          → debug-inspect.ts  — snapshot of a page
 */

import { crawlerDebug }                                from "./debug";
import { crawlerDebugInspect, crawlerSnapshotPage }   from "./debug-inspect";
import { fetchPrescriptionActivities }                from "./activities";
import { crawlerScout }                               from "./scout";
import { crawlerProbe }                               from "./probe";
import { crawlerXhrMap }                              from "./xhr-map";
import { crawlerPrescriptionDetailDebug }             from "./prescription-detail";
import { crawlerPatientDetailDebug }                  from "./patient-detail";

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
  // Migration/refresh actions → use crawler/index.ts instead:
  // migrate-patients, migrate-prescriptions, refresh-patients, refresh-prescriptions,
  // full-refresh, integrity-check
};

// ── CLI entry (only runs when this file is executed directly) ─────────────────

const argv1 = process.argv[1]?.replace(/\\/g, "/");
if (
  argv1?.endsWith("vietmis-crawler/index.ts") ||
  argv1?.endsWith("vietmis-crawler/index.js")
) {
  const args = parseArgv();
  const action = args["action"] as string;
  console.log(`[vietmis-crawler] running action: ${action}`);

  const fn = actions[action];
  if (!fn) {
    console.error(
      `[vietmis-crawler] Unknown action: "${action}". Valid: ${Object.keys(actions).join(" | ")}`,
    );
    console.error("[vietmis-crawler] For migrate/refresh actions, use: npm run migrate -- --action=...");
    process.exit(1);
  }

  fn().catch((err) => {
    console.error("[vietmis-crawler] error:", err);
    process.exit(1);
  });
}

// ── Exports for external callers ──────────────────────────────────────────────
export { crawlerDebug };
