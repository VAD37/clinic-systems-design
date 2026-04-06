/**
 * crawler/index.ts — CLI entry point for migration and refresh actions.
 *
 * This service is separate from vietmis-crawler/ (pure scraper).
 * It owns the browser session and orchestrates: scrape → DB upsert → file sync.
 *
 * CLI usage:
 *   npm run migrate -- --action=migrate-patients [--limit=N] [--codes=BN...]
 *   npm run migrate -- --action=migrate-prescriptions [--limit=N]
 *   npm run migrate -- --action=refresh-patients [--days=N]
 *   npm run migrate -- --action=refresh-prescriptions
 *   npm run migrate -- --action=full-refresh [--days=N]
 *   npm run migrate -- --action=integrity-check
 *   npm run migrate -- --action=crawl-medicines
 *   npm run migrate -- --action=migrate-medicines
 *
 * Actions:
 *   migrate-patients       → migration.ts — one-time full patient migration
 *   migrate-prescriptions  → migration.ts — one-time full prescription migration
 *   refresh-patients       → refresh.ts   — incremental patient refresh (last N days)
 *   refresh-prescriptions  → refresh.ts   — refresh prescriptions from list page
 *   full-refresh           → refresh.ts   — both passes (patients + prescriptions)
 *   integrity-check        → integrity-check.ts — gap check against vietmis
 *   crawl-medicines        → medicines.ts — full catalog scrape → DB upsert
 */

import { getBrowserContext, closeBrowser } from "../vietmis-crawler/browser";
import { getLoggedInPage }                 from "../vietmis-crawler/auth";
import { runService }                      from "../../shared/runner";
import { runMigratePatients, runMigratePrescriptions } from "./migration";
import { runRefreshPatients, runRefreshPrescriptions, runFullRefresh } from "./refresh";
import { runIntegrityCheck } from "./integrity-check";
import { syncMedicinesFromList, migrateMedicineDetails } from "./medicines";

// ── Arg parser ────────────────────────────────────────────────────────────────

function parseArgv(): Record<string, string | true> {
  return Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? true];
    }),
  );
}

// ── Action handlers ───────────────────────────────────────────────────────────

async function migratePatients(): Promise<void> {
  const argv  = parseArgv();
  const limit = parseInt(argv["limit"] as string ?? "0", 10) || undefined;
  const codes = typeof argv["codes"] === "string" ? argv["codes"].split(",") : undefined;

  await runService("migrate-patients", async () => {
    const ctx     = await getBrowserContext();
    const page    = await getLoggedInPage(ctx);
    const summary = await runMigratePatients(page, ctx, { limit, codes });
    await closeBrowser();
    console.log(`Done: ${summary.passed}/${summary.total} patients migrated`);
    if (summary.errors.length > 0) {
      console.log("Errors:", summary.errors.map((e) => `${e.code}: ${e.error}`).join("\n"));
    }
  });
}

async function migratePrescriptions(): Promise<void> {
  const argv  = parseArgv();
  const limit = parseInt(argv["limit"] as string ?? "0", 10) || undefined;
  const concurrency = Math.max(1, parseInt(argv["concurrency"] as string ?? "8", 10) || 8);

  await runService("migrate-prescriptions", async () => {
    const ctx     = await getBrowserContext();
    const page    = await getLoggedInPage(ctx);
    const summary = await runMigratePrescriptions(page, { limit, concurrency });
    await closeBrowser();
    console.log(`Done: ${summary.passed}/${summary.total} prescriptions migrated`);
  });
}

async function refreshPatients(): Promise<void> {
  const argv = parseArgv();
  const days = parseInt(argv["days"] as string ?? "7", 10);

  await runService("refresh-patients", async () => {
    const ctx     = await getBrowserContext();
    const page    = await getLoggedInPage(ctx);
    const summary = await runRefreshPatients(page, ctx, days);
    await closeBrowser();
    console.log(`Done: ${summary.passed}/${summary.total} patients refreshed`);
  });
}

async function refreshPrescriptions(): Promise<void> {
  await runService("refresh-prescriptions", async () => {
    const ctx     = await getBrowserContext();
    const page    = await getLoggedInPage(ctx);
    const summary = await runRefreshPrescriptions(page);
    await closeBrowser();
    console.log(`Done: ${summary.passed}/${summary.total} prescriptions refreshed`);
  });
}

async function fullRefresh(): Promise<void> {
  const argv = parseArgv();
  const days = parseInt(argv["days"] as string ?? "7", 10);

  await runService("full-refresh", async () => {
    const ctx    = await getBrowserContext();
    const page   = await getLoggedInPage(ctx);
    const result = await runFullRefresh(page, ctx, days);
    await closeBrowser();
    console.log(
      `Done: patients ${result.patients.passed}/${result.patients.total}, ` +
      `prescriptions ${result.prescriptions.passed}/${result.prescriptions.total}`,
    );
  });
}

async function crawlMedicines(): Promise<void> {
  await runService("crawler-medicines", async () => {
    const ctx     = await getBrowserContext();
    const page    = await getLoggedInPage(ctx);
    const summary = await syncMedicinesFromList(page);
    await closeBrowser();
    console.log(
      `Done: ${summary.upserted}/${summary.total} medicines synced ` +
      `(new: ${summary.newMedicines}, detail failures: ${summary.detailFailed}, upsert failures: ${summary.upsertFailed})`,
    );
  });
}

async function migrateAllMedicineDetails(): Promise<void> {
  await runService("crawler-medicines", async () => {
    const ctx     = await getBrowserContext();
    const page    = await getLoggedInPage(ctx);
    const summary = await migrateMedicineDetails(page);
    await closeBrowser();
    console.log(
      `Done: ${summary.upserted}/${summary.total} medicines migrated with full detail ` +
      `(failures: ${summary.detailFailed + summary.upsertFailed})`,
    );
  });
}

async function integrityCheck(): Promise<void> {
  await runService("integrity-check", async () => {
    const ctx    = await getBrowserContext();
    const page   = await getLoggedInPage(ctx);
    const result = await runIntegrityCheck(page, ctx);
    await closeBrowser();
    console.log(
      `Done: ${result.patients.missingCount} missing patients synced ` +
      `(${result.patients.passed} ok), ` +
      `${result.prescriptions.missingCount} missing prescriptions synced ` +
      `(${result.prescriptions.passed} ok)`,
    );
  });
}

// ── Action dispatch ───────────────────────────────────────────────────────────

const actions: Record<string, () => Promise<void>> = {
  "migrate-patients":      migratePatients,
  "migrate-prescriptions": migratePrescriptions,
  "refresh-patients":      refreshPatients,
  "refresh-prescriptions": refreshPrescriptions,
  "full-refresh":          fullRefresh,
  "integrity-check":       integrityCheck,
  "crawl-medicines":       crawlMedicines,
  "migrate-medicines":     migrateAllMedicineDetails,
};

// ── CLI entry (only when executed directly) ───────────────────────────────────

const argv1 = process.argv[1]?.replace(/\\/g, "/");
if (argv1?.endsWith("crawler/index.ts") || argv1?.endsWith("crawler/index.js")) {
  const args   = parseArgv();
  const action = args["action"] as string;

  console.log(`[crawler] running action: ${action}`);

  const fn = actions[action];
  if (!fn) {
    console.error(
      `[crawler] Unknown action: "${action}". Valid: ${Object.keys(actions).join(" | ")}`,
    );
    process.exit(1);
  }

  fn().catch((err) => {
    console.error("[crawler] error:", err);
    process.exit(1);
  });
}

// ── Exports for scheduler and other callers ────────────────────────────────────
export { runFullRefresh, runIntegrityCheck };
