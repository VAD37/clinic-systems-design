/**
 * Crawler — main operations redirection.
 *
 * This file is the CLI entry point and action dispatch table only.
 * No heavy logic lives here — each action is implemented in its own file.
 *
 * CLI usage:
 *   npm run crawler -- --action=debug
 *   npm run crawler -- --action=excel-export --target=all --mode=full
 *   npm run crawler -- --action=scrape-patients
 *   npm run crawler -- --action=scrape-invoice-details --codes=HD260323001
 *   npm run crawler -- --action=scrape-presc-details --codes=DT260323001
 *
 * Actions:
 *   debug                  → debug.ts                — headed browser, live network log
 *   snapshot-activities    → activities.ts           — scrape dashboard activities
 *   patient-list           → patients.ts             — scrape all patient list pages to xlsx
 *   scrape-patients        → patients.ts             — alias for patient-list
 *   scout                  → scout.ts                — explore site structure
 *   probe                  → probe.ts                — deep endpoint discovery
 *   xhr-map                → xhr-map.ts              — automated XHR discovery across all pages
 *   excel-export           → excel-export.ts         — download site Excel exports for all entities
 *   scrape-invoice-details → invoice-detail.ts       — scrape /bills/{code} detail pages
 *   scrape-presc-details   → prescription-detail.ts  — scrape /presc/{code} detail pages
 *   scrape-prescriptions   → prescriptions.ts        — scrape Đơn thuốc list to xlsx
 *   scrape-examlist        → patient-examlist.ts     — scrape Danh sách BN khám to xlsx
 *   fresh-crawl            → fresh-crawl.ts          — daily combo: plist01 + /presc detail
 *   export-presc-medicines → prescription-medicines.ts — Excel export: medicine-level data
 */

import { crawlerDebug }              from "./debug";
import { crawlerSnapshotActivities } from "./activities";
import { crawlerPatientList }        from "./patients";
import { crawlerScout }              from "./scout";
import { crawlerProbe }              from "./probe";
import { crawlerXhrMap }             from "./xhr-map";
import { crawlerExcelExport }        from "./excel-export";
import { crawlerInvoiceDetail }      from "./invoice-detail";
import { crawlerPrescriptionDetail } from "./prescription-detail";
import { crawlerScrapePrescritions } from "./prescriptions";
import { crawlerPatientExamList }    from "./patient-examlist";
import { crawlerFreshCrawl }             from "./fresh-crawl";
import { crawlerPrescriptionMedicines }  from "./prescription-medicines";

// ── Action dispatch ───────────────────────────────────────────────────────────

const actions: Record<string, () => Promise<void>> = {
  "debug":                  crawlerDebug,
  "snapshot-activities":    crawlerSnapshotActivities,
  "patient-list":           crawlerPatientList,
  "scrape-patients":        crawlerPatientList,
  "scout":                  crawlerScout,
  "probe":                  crawlerProbe,
  "xhr-map":                crawlerXhrMap,
  "excel-export":           crawlerExcelExport,
  "scrape-invoice-details": crawlerInvoiceDetail,
  "scrape-presc-details":   crawlerPrescriptionDetail,
  "scrape-prescriptions":   crawlerScrapePrescritions,
  "scrape-examlist":        crawlerPatientExamList,
  "fresh-crawl":            crawlerFreshCrawl,
  "export-presc-medicines": crawlerPrescriptionMedicines,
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
