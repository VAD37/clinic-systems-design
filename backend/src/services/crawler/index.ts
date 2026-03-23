/**
 * Crawler — main operations redirection.
 *
 * This file is the CLI entry point and action dispatch table only.
 * No heavy logic lives here — each action is implemented in its own file.
 *
 * CLI usage:
 *   npm run crawler -- --action=debug
 *   npm run crawler -- --action=snapshot-activities
 *
 * Actions:
 *   debug                → debug.ts        — headed browser, live network log, interactive DOM commands
 *   snapshot-activities  → activities.ts   — scrape "Các hoạt động mới nhất" from home dashboard
 *   patient-list         → patients.ts     — open patient list page (/_a1_1-117_14-plist01_2-1.html)
 *   scout                → scout.ts        — explore site structure, screenshot all views, write findings doc
 *   probe                → probe.ts        — deep endpoint discovery: REST URLs, XHR, form fields
 */

import { crawlerDebug }              from "./debug";
import { crawlerSnapshotActivities } from "./activities";
import { crawlerPatientList }        from "./patients";
import { crawlerScout }              from "./scout";
import { crawlerProbe }              from "./probe";
import { crawlerXhrMap }             from "./xhr-map";

// ── Action dispatch ───────────────────────────────────────────────────────────

const actions: Record<string, () => Promise<void>> = {
  "debug":               crawlerDebug,
  "snapshot-activities": crawlerSnapshotActivities,
  "patient-list":        crawlerPatientList,
  "scout":               crawlerScout,
  "probe":               crawlerProbe,
  "xhr-map":             crawlerXhrMap,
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
