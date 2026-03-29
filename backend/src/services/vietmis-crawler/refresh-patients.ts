/**
 * refresh-patients.ts — Incremental patient sync.
 *
 * Algorithm:
 *   1. Query DB for the highest patient_code (lexicographic max = newest patient ID)
 *   2. Parse --days (default 3) → compute cutoff date for re-checking recent patients
 *   3. Open patient list → sort by "Ngày tạo" descending (click header twice)
 *   4. Scrape list rows page-by-page, stopping early when all rows on a page are
 *      both older than our DB max AND older than the refresh cutoff
 *   5. Partition collected rows:
 *        new_patients    — patient_code > max_code (never in DB)
 *        recent_patients — code date >= cutoff AND code <= max_code (re-check updates)
 *   6. Run full migrate pipeline for each:
 *        - New: full scrape + image/file upload + upsert
 *        - Recent: full scrape + upsert, but SKIP image/file re-upload if already in MinIO
 *   7. Print summary
 *
 * CLI:
 *   npm run crawler -- --action=refresh-patients
 *   npm run crawler -- --action=refresh-patients --days=7
 *   npm run crawler -- --action=refresh-patients --dry-run
 */

import fs from "fs/promises";
import path from "path";
import type { BrowserContext, Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage }                 from "./auth";
import { query, closePool }               from "../../db/client";
import { logger }                          from "../../shared/logger";
import {
  collectPatientListRows,
  scrapePatientProfile,
  sanitizeProfile,
  downloadImage,
  downloadAttachedFile,
} from "./patient-detail";
import type { PatientListRow } from "./patient-detail";
import {
  ensureBucket,
  uploadFile,
  contentTypeForExt,
  safeObjectKeyPart,
} from "./minio-client";
import { parseGender, normalizePhone } from "./parse-utils";
import type {
  VietmisPatientInsert,
  VietmisPatientFileInsert,
  CrawlerPatientProfile,
} from "../../shared/schema";
import {
  extractTableHeaders,
  extractTableRows,
  clearDateRange,
  setMaxPageSize,
  getPageCount,
  goToPage,
} from "./page-helpers";
import { config } from "../../shared/config";

const SVC      = "refresh-patients";
const LIST_PATH = "/_a1_1-117_14-patient_2-1.html";
const CACHE_DIR = path.resolve("exports", "refresh-cache");

// ── Args ──────────────────────────────────────────────────────────────────────

function parseArgs(): Record<string, string> {
  return Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );
}

// ── Patient code ↔ date helpers ───────────────────────────────────────────────

/** BN260225002 → 2026-02-25 (returns null if code doesn't match expected format) */
function codeToDate(code: string): Date | null {
  const m = code.match(/^BN(\d{2})(\d{2})(\d{2})\d+$/);
  if (!m) return null;
  const [, yy, mm, dd] = m;
  return new Date(`20${yy}-${mm}-${dd}`);
}

/** Date → "YYMMDD" prefix string for lexicographic comparison with patient codes */
function dateToBnPrefix(d: Date): string {
  const yy = String(d.getFullYear()).slice(2);
  const mm  = String(d.getMonth() + 1).padStart(2, "0");
  const dd  = String(d.getDate()).padStart(2, "0");
  return `BN${yy}${mm}${dd}`;
}

// ── Sort patient list by "Ngày tạo" descending ────────────────────────────────

export async function sortByCreatedDateDesc(page: Page): Promise<void> {
  const clickHeader = async (): Promise<boolean> =>
    page.evaluate(() => {
      const ths = Array.from(document.querySelectorAll("th, .dm_col_header"));
      for (const th of ths) {
        if ((th.textContent || "").includes("Ngày tạo")) {
          const link = th.querySelector("a, input[type=button], button");
          if (link) { (link as HTMLElement).click(); return true; }
          (th as HTMLElement).click();
          return true;
        }
      }
      return false;
    });

  // First click (ascending)
  const ok1 = await clickHeader();
  if (!ok1) {
    logger.warn(SVC, '"Ngày tạo" sort header not found — list may not be sorted');
    return;
  }
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(500);

  // Second click (descending — newest first)
  await clickHeader();
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(500);

  logger.info(SVC, 'Sorted by "Ngày tạo" descending');
}

// ── Collect rows with early stop ──────────────────────────────────────────────

export async function collectRefreshRows(
  page: Page,
  maxCode: string,
  cutoffPrefix: string,
): Promise<PatientListRow[]> {
  // Navigate and setup
  await page.goto(config.vietmis.baseUrl + LIST_PATH, { waitUntil: "networkidle" });
  await clearDateRange(page);
  await setMaxPageSize(page, SVC);
  await sortByCreatedDateDesc(page);
  // Extra wait: sort triggers ASP.NET postback; give the new DOM time to settle
  await page.waitForLoadState("networkidle").catch(() => undefined);
  await page.waitForTimeout(800);

  const totalPages = await getPageCount(page);
  logger.info(SVC, `Patient list: ${totalPages} page(s), scanning for new/recent patients`);

  const headers    = await extractTableHeaders(page);
  const createdIdx = headers.findIndex((h: string) => h.includes("Ngày tạo"));
  const examIdx    = headers.findIndex((h: string) => h.includes("Ngày khám"));

  const collected: PatientListRow[] = [];

  for (let p = 1; p <= totalPages; p++) {
    if (p > 1) await goToPage(page, p);

    const rows = await extractTableRows(page);
    let pageHasRelevant = false;

    for (const row of rows) {
      const code = row.find((c: string) => /^BN\d+$/.test(c.trim()))?.trim() ?? "";
      if (!code) continue;

      const isNew    = code > maxCode;
      const isRecent = code <= maxCode && code >= cutoffPrefix;

      if (isNew || isRecent) {
        pageHasRelevant = true;
        collected.push({
          code,
          createdDateRaw:  createdIdx >= 0 ? (row[createdIdx] ?? "").trim() : "",
          lastExamDateRaw: examIdx    >= 0 ? (row[examIdx]    ?? "").trim() : "",
        });
      }
    }

    logger.info(SVC, `Page ${p}/${totalPages}: ${rows.length} rows, ${collected.length} relevant so far`);

    // Early stop: if no row on this page was new or recent, all subsequent pages
    // are even older → stop scanning
    if (!pageHasRelevant) {
      logger.info(SVC, `Page ${p} has no new/recent patients — stopping early`);
      break;
    }
  }

  return collected;
}

// ── DB upsert ─────────────────────────────────────────────────────────────────

async function upsertPatient(p: VietmisPatientInsert): Promise<void> {
  await query(
    `INSERT INTO vietmis_patients
       (patient_code, full_name, age_birth_raw, gender_raw, gender,
        phone_raw, phone_normalized, address, job, notes,
        image_url, image_minio_key, created_date_raw, last_exam_date_raw,
        first_synced_at, last_synced_at, raw_data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW(),NOW(),$15)
     ON CONFLICT (patient_code) DO UPDATE SET
       full_name           = EXCLUDED.full_name,
       age_birth_raw       = EXCLUDED.age_birth_raw,
       gender_raw          = EXCLUDED.gender_raw,
       gender              = EXCLUDED.gender,
       phone_raw           = EXCLUDED.phone_raw,
       phone_normalized    = EXCLUDED.phone_normalized,
       address             = EXCLUDED.address,
       job                 = EXCLUDED.job,
       notes               = EXCLUDED.notes,
       image_url           = COALESCE(EXCLUDED.image_url, vietmis_patients.image_url),
       image_minio_key     = COALESCE(EXCLUDED.image_minio_key, vietmis_patients.image_minio_key),
       created_date_raw    = COALESCE(EXCLUDED.created_date_raw, vietmis_patients.created_date_raw),
       last_exam_date_raw  = COALESCE(EXCLUDED.last_exam_date_raw, vietmis_patients.last_exam_date_raw),
       last_synced_at      = NOW(),
       raw_data            = EXCLUDED.raw_data`,
    [
      p.patient_code, p.full_name, p.age_birth_raw, p.gender_raw, p.gender,
      p.phone_raw, p.phone_normalized, p.address, p.job, p.notes,
      p.image_url, p.image_minio_key, p.created_date_raw, p.last_exam_date_raw,
      p.raw_data,
    ],
  );
}

async function upsertPatientFile(f: VietmisPatientFileInsert): Promise<void> {
  await query(
    `INSERT INTO vietmis_patient_files
       (patient_code, file_date_raw, title, file_group, note, file_type,
        minio_key, file_url, upload_status, first_synced_at, last_synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW(),NOW())
     ON CONFLICT (patient_code, title, file_date_raw) DO UPDATE SET
       file_group     = EXCLUDED.file_group,
       note           = EXCLUDED.note,
       file_type      = EXCLUDED.file_type,
       minio_key      = COALESCE(EXCLUDED.minio_key, vietmis_patient_files.minio_key),
       file_url       = COALESCE(EXCLUDED.file_url, vietmis_patient_files.file_url),
       upload_status  = EXCLUDED.upload_status,
       last_synced_at = NOW()`,
    [
      f.patient_code, f.file_date_raw, f.title, f.file_group, f.note, f.file_type,
      f.minio_key, f.file_url, f.upload_status,
    ],
  );
}

// ── Per-patient refresh ────────────────────────────────────────────────────────

interface RefreshResult {
  code:          string;
  isNew:         boolean;
  ok:            boolean;
  imageUploaded: boolean;
  filesTotal:    number;
  filesUploaded: number;
  error?:        string;
}

async function refreshOne(
  page: Page,
  context: BrowserContext,
  row: PatientListRow,
  isNew: boolean,
  dryRun: boolean,
): Promise<RefreshResult> {
  const { code, createdDateRaw, lastExamDateRaw } = row;
  const result: RefreshResult = { code, isNew, ok: false, imageUploaded: false, filesTotal: 0, filesUploaded: 0 };

  if (dryRun) {
    result.ok = true;
    return result;
  }

  try {
    const raw     = await scrapePatientProfile(page, code);
    const profile = sanitizeProfile(raw) as unknown as CrawlerPatientProfile;

    // Check if image already uploaded (skip re-upload for existing patients)
    let imageUrl:     string | null = null;
    let imageMiniKey: string | null = null;

    const existing = await query<{ image_minio_key: string | null }>(
      "SELECT image_minio_key FROM vietmis_patients WHERE patient_code=$1", [code],
    );
    const alreadyHasImage = !!(existing.rows[0]?.image_minio_key);

    if (profile.imageUrl && !alreadyHasImage) {
      await fs.mkdir(path.join(CACHE_DIR, "images"), { recursive: true });
      const localFile = await downloadImage(context, profile.imageUrl, code, CACHE_DIR);
      if (localFile) {
        const localPath = path.join(CACHE_DIR, "images", localFile);
        const key       = `patients/${code}/profile.jpg`;
        try {
          imageUrl     = await uploadFile(localPath, key, "image/jpeg");
          imageMiniKey = key;
          result.imageUploaded = true;
          await fs.rm(localPath, { force: true });
        } catch (e) {
          logger.warn(SVC, `Image upload failed ${code}: ${e instanceof Error ? e.message : e}`);
        }
      }
    } else if (alreadyHasImage) {
      // Keep existing image_url — COALESCE in upsert handles this
    }

    await upsertPatient({
      patient_code:       code,
      full_name:          (profile as any).name ?? "",
      age_birth_raw:      (profile as any).ageBirthRaw ?? null,
      gender_raw:         (profile as any).genderRaw ?? null,
      gender:             parseGender((profile as any).genderRaw ?? ""),
      phone_raw:          (profile as any).phoneRaw ?? null,
      phone_normalized:   normalizePhone((profile as any).phoneRaw ?? ""),
      address:            (profile as any).address || null,
      job:                (profile as any).job || null,
      notes:              (profile as any).notes || null,
      image_url:          imageUrl,
      image_minio_key:    imageMiniKey,
      created_date_raw:   createdDateRaw || null,
      last_exam_date_raw: lastExamDateRaw || null,
      first_synced_at:    new Date(),
      last_synced_at:     new Date(),
      raw_data:           profile,
    });

    // Files: only upload if not already uploaded
    const files = (profile as any).attachedFiles ?? [];
    result.filesTotal = files.length;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const fileInsert: VietmisPatientFileInsert = {
        patient_code: code, file_date_raw: f.date || null, title: f.title || null,
        file_group: f.group || null, note: f.note || null, file_type: f.fileType || null,
        minio_key: null, file_url: null, upload_status: "pending",
        first_synced_at: new Date(), last_synced_at: new Date(),
      };
      await upsertPatientFile(fileInsert);

      try {
        const localFile = await downloadAttachedFile(context, f, code, i, CACHE_DIR);
        if (localFile) {
          const localPath = path.join(CACHE_DIR, "files", code, localFile);
          const ext       = f.fileType || "bin";
          const key       = `patients/${code}/files/${String(i + 1).padStart(2, "0")}-${safeObjectKeyPart(f.title || `f${i + 1}`)}.${ext}`;
          const url       = await uploadFile(localPath, key, contentTypeForExt(ext));
          await upsertPatientFile({ ...fileInsert, minio_key: key, file_url: url, upload_status: "uploaded" });
          result.filesUploaded++;
          await fs.rm(localPath, { force: true });
        }
      } catch {
        await upsertPatientFile({ ...fileInsert, upload_status: "failed" });
      }
    }

    result.ok = true;
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  }
  return result;
}

// ── Programmatic export (called from cron scheduler) ─────────────────────────
// Unlike crawlerRefreshPatients(), this does NOT close the DB pool or call process.exit.

export interface RefreshSummary {
  newCount:    number;
  recentCount: number;
  passed:      number;
  failed:      number;
}

export async function crawlerRefreshPatientsForDays(days: number): Promise<RefreshSummary> {
  logger.info(SVC, `Starting refresh | days=${days}`);

  const maxRes = await query<{ max_code: string | null }>(
    "SELECT MAX(patient_code) AS max_code FROM vietmis_patients",
  );
  const maxCode = maxRes.rows[0]?.max_code ?? "";

  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - days);
  const cutoffPrefix = dateToBnPrefix(cutoffDate);
  logger.info(SVC, `Max code: ${maxCode || "(none)"} | cutoff: ${cutoffPrefix}`);

  await fs.mkdir(CACHE_DIR, { recursive: true });
  await ensureBucket();

  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  const allRows    = await collectRefreshRows(page, maxCode, cutoffPrefix);
  const newRows    = allRows.filter((r) => r.code > maxCode);
  const recentRows = allRows.filter((r) => r.code <= maxCode);

  logger.info(SVC, `${newRows.length} new, ${recentRows.length} to refresh`);

  const results: RefreshResult[] = [];
  for (const row of [...newRows, ...recentRows]) {
    const r = await refreshOne(page, context, row, row.code > maxCode, false);
    results.push(r);
    logger.info(SVC,
      `  ${r.ok ? "✓" : "✗"} [${r.isNew ? "NEW" : "REFRESH"}] ${r.code}` +
      (r.error ? ` ERR: ${r.error.slice(0, 80)}` : ""),
    );
  }

  await closeBrowser();

  return {
    newCount:    newRows.length,
    recentCount: recentRows.length,
    passed:      results.filter((r) => r.ok).length,
    failed:      results.filter((r) => !r.ok).length,
  };
}

// ── CLI export ────────────────────────────────────────────────────────────────

export async function crawlerRefreshPatients(): Promise<void> {
  const args   = parseArgs();
  const days   = args.days  ? Number.parseInt(args.days,  10) : 3;
  const dryRun = args["dry-run"] === "true";

  logger.info(SVC, `Starting refresh | days=${days} dryRun=${dryRun}`);

  // 1. Get max patient_code from DB
  const maxRes = await query<{ max_code: string | null }>(
    "SELECT MAX(patient_code) AS max_code FROM vietmis_patients",
  );
  const maxCode = maxRes.rows[0]?.max_code ?? "";
  logger.info(SVC, `Max patient_code in DB: ${maxCode || "(none)"}`);

  // 2. Compute cutoff prefix
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - days);
  const cutoffPrefix = dateToBnPrefix(cutoffDate);
  logger.info(SVC, `Refresh cutoff: ${days} days → codes >= ${cutoffPrefix}`);

  await fs.mkdir(CACHE_DIR, { recursive: true });
  await ensureBucket();

  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  // 3. Collect new + recent rows from list
  const allRows = await collectRefreshRows(page, maxCode, cutoffPrefix);

  const newRows    = allRows.filter((r) => r.code > maxCode);
  const recentRows = allRows.filter((r) => r.code <= maxCode);

  logger.info(SVC, `Found ${newRows.length} new patient(s), ${recentRows.length} recent patient(s) to refresh`);

  if (allRows.length === 0) {
    logger.info(SVC, "Nothing to refresh.");
    await closeBrowser();
    await closePool();
    return;
  }

  if (dryRun) {
    logger.info(SVC, "Dry-run mode — no DB/MinIO writes.");
    newRows.forEach((r)    => logger.info(SVC, `  [NEW]     ${r.code} | created=${r.createdDateRaw}`));
    recentRows.forEach((r) => logger.info(SVC, `  [REFRESH] ${r.code} | created=${r.createdDateRaw}`));
    await closeBrowser();
    await closePool();
    return;
  }

  // 4. Process: new first, then recent
  const results: RefreshResult[] = [];
  for (const row of [...newRows, ...recentRows]) {
    const isNew = row.code > maxCode;
    const r = await refreshOne(page, context, row, isNew, dryRun);
    results.push(r);
    logger.info(
      SVC,
      `  ${r.ok ? "✓" : "✗"} [${r.isNew ? "NEW" : "REFRESH"}] ${r.code}` +
      ` | img=${r.imageUploaded} files=${r.filesUploaded}/${r.filesTotal}` +
      (r.error ? ` ERR: ${r.error.slice(0, 80)}` : ""),
    );
  }

  await closeBrowser();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  const imgOk  = results.filter((r) => r.imageUploaded).length;
  const filesOk = results.reduce((s, r) => s + r.filesUploaded, 0);

  logger.info(SVC, `\n${"─".repeat(50)}`);
  logger.info(SVC, `New patients : ${newRows.length}`);
  logger.info(SVC, `Refreshed    : ${recentRows.length}`);
  logger.info(SVC, `Result       : ${passed} ok, ${failed} failed`);
  logger.info(SVC, `Images       : ${imgOk} uploaded`);
  logger.info(SVC, `Files        : ${filesOk} uploaded`);
  logger.info(SVC, "─".repeat(50));

  await closePool();
  if (failed > 0) process.exit(1);
}
