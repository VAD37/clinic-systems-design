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
 *   npm run crawler:http-bootstrap [-- --maxPages=N]
 *
 * Actions:
 *   migrate-patients       → migration.ts — one-time full patient migration
 *   migrate-prescriptions  → migration.ts — one-time full prescription migration
 *   refresh-patients       → refresh.ts   — incremental patient refresh (last N days)
 *   refresh-prescriptions  → refresh.ts   — refresh prescriptions from list page
 *   full-refresh           → refresh.ts   — both passes (patients + prescriptions)
 *   integrity-check        → integrity-check.ts — gap check against vietmis
 *   crawl-medicines        → medicines.ts — full catalog scrape → DB upsert
 *   http-bootstrap         → http-bootstrap.ts — browser-free from-scratch crawl
 *                            (drain prescription list over HTTP → idempotent upserts)
 */

import { getBrowserContext, closeBrowser } from "../vietmis-crawler/browser";
import { getLoggedInPage }                 from "../vietmis-crawler/auth";
import { runService }                      from "../../shared/runner";
import { createVietmisClient }             from "../vietmis-http";
import type { CrawlerPrescriptionListRow } from "../../shared/schema";
import { runMigratePatients, runMigratePrescriptions } from "./migration";
import { runRefreshPatients, runRefreshPrescriptions, runFullRefresh } from "./refresh";
import { runIntegrityCheck } from "./integrity-check";
import { syncMedicinesFromList, migrateMedicineDetails } from "./medicines";
import { writeOnePatientProfile, writeOnePrescription } from "./single";
import { runHttpBootstrap, type HttpBootstrapDeps } from "./http-bootstrap";
import { syncPatientFilesHttp, defaultHttpPatientFilesDeps } from "./http-patient-files";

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

/**
 * http-bootstrap — browser-free "crawl from the beginning".
 *
 * Uses the HTTP-only vietmis client (no Playwright): drains the prescription
 * list, then syncs each discovered patient + prescription through the SAME
 * idempotent db-sync upserts the 5-min incremental refresh uses. No browser is
 * opened here (no getBrowserContext/getLoggedInPage) and no new write path is
 * added — re-running restores hard-deleted rows without creating duplicates.
 *
 * Patient images + attached files ARE synced here — over HTTP, no browser:
 * they are plain cookie-authenticated vietmis URLs, so `syncPatientFilesHttp`
 * fetches the bytes via the same client and uploads them to MinIO with the
 * usual change-detection. The only limitation kept on the browser path is
 * patient-list scout enumeration (patients are found only via the prescription
 * list). See docs/services/crawler.md.
 */
async function httpBootstrap(): Promise<void> {
  const argv        = parseArgv();
  const maxPagesArg = typeof argv["maxPages"] === "string" ? argv["maxPages"] : "";
  const maxPages    = parseInt(maxPagesArg, 10) || undefined;

  await runService("http-bootstrap", async () => {
    const client = createVietmisClient();
    // Browser-free asset downloader: fetch image/file bytes over the client's
    // authenticated session and upload straight to MinIO.
    const fileDeps = defaultHttpPatientFilesDeps((url) => client.fetchAsset(url));

    const deps: HttpBootstrapDeps = {
      client,
      // Profile write core + image/file MinIO sync — all over HTTP, no Chromium.
      syncPatient: async (code: string): Promise<void> => {
        const profile      = await client.getPatientProfile(code);
        const { clientId } = await writeOnePatientProfile(profile, code);
        await syncPatientFilesHttp(fileDeps, profile, code, clientId);
      },
      // Same HTTP fetch + idempotent upsert the incremental refresh uses.
      syncPrescription: async (row: CrawlerPrescriptionListRow): Promise<void> => {
        const detail = await client.getPrescriptionDetail(row.prescriptionCode);
        await writeOnePrescription(row, detail);
      },
    };

    const result = await runHttpBootstrap(deps, { maxPages });
    console.log(
      `Done: seen ${result.prescriptionsSeen}, ` +
      `patients ${result.patientsSynced}, prescriptions ${result.prescriptionsSynced}, ` +
      `failures ${result.failures}`,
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
  "http-bootstrap":        httpBootstrap,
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
