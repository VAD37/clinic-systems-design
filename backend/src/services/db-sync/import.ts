/**
 * import.ts — Orchestrates the full import pipeline: browser → scrape → upsert.
 *
 * This is the ONLY place that calls both crawler scraping functions and db-sync upserts together.
 * Crawler code (patient-detail, prescriptions, etc.) has zero DB imports.
 * DB-sync code (upsert-*) has zero Playwright imports.
 * This file is the wiring layer between them.
 */

import path from "path";
import type { Page, BrowserContext } from "playwright";
import { logger } from "../../shared/logger";
import {
  scrapePatientProfile,
  sanitizeProfile,
  collectBnCodes,
  downloadImage,
  downloadAttachedFile,
} from "../vietmis-crawler/patient-detail";
import { extractPrescriptionListRows } from "../vietmis-crawler/prescriptions";
import { scrapePrescDetailTyped } from "../vietmis-crawler/prescription-detail";
import { collectRefreshRows, sortByCreatedDateDesc } from "../vietmis-crawler/refresh-patients";
import { uploadFile, ensureBucket, safeObjectKeyPart, contentTypeForExt } from "./minio";
import { upsertClientFromProfile, upsertVietmisPatient, upsertPatientFile } from "./upsert-patients";
import { upsertVietmisPrescription, upsertPrescriptionMedicines } from "./upsert-prescriptions";
import { config } from "../../shared/config";
import type { CrawlerPatientProfile } from "../../shared/schema";

const SVC = "db-sync/import";

export type ImportSummary = {
  total: number;
  passed: number;
  failed: number;
  errors: Array<{ code: string; error: string }>;
};

// ── Patient import ─────────────────────────────────────────────────────────────

/** Import a single patient: scrape → upsert clients first → upsert vietmis raw. */
export async function importOnePatient(
  page: Page,
  context: BrowserContext,
  patientCode: string,
): Promise<void> {
  // 1. Scrape + sanitize
  // sanitizeProfile returns PatientProfile; cast to CrawlerPatientProfile for DB layer
  const raw       = await scrapePatientProfile(page, patientCode);
  const profile   = sanitizeProfile(raw) as unknown as CrawlerPatientProfile;

  // 2. Upload image to MinIO (before any DB write — failure is non-fatal)
  let imageUrl: string | null = null;
  let minioKey: string | null = null;
  if (profile.imageUrl) {
    try {
      await ensureBucket();
      const key      = `patients/${patientCode}/profile.jpg`;
      const cacheDir = config.cache.dir;
      // downloadImage saves to disk and returns the local filename (or "" on failure)
      const localFilename = await downloadImage(context, profile.imageUrl, patientCode, cacheDir);
      if (localFilename) {
        const localPath = path.join(cacheDir, "images", localFilename);
        imageUrl = await uploadFile(localPath, key, "image/jpeg");
        minioKey = key;
      }
    } catch (err) {
      logger.warn(SVC, `Image upload failed for ${patientCode}: ${String(err)}`);
    }
  }

  // 3. Upsert clients FIRST — get UUID
  const clientId = await upsertClientFromProfile(profile);

  // 4. Upsert vietmis_patients with client_id already set
  await upsertVietmisPatient(profile, clientId, imageUrl, minioKey);

  // 5. Process attached files (non-fatal per file)
  const attachedFiles = profile.attachedFiles ?? [];
  for (let i = 0; i < attachedFiles.length; i++) {
    const file = attachedFiles[i];
    try {
      const ext     = file.fileType ?? "bin";
      const safe    = safeObjectKeyPart(file.title ?? `file_${i}`);
      const key     = `patients/${patientCode}/files/${String(i + 1).padStart(2, "0")}-${safe}.${ext}`;
      const cacheDir = config.cache.dir;
      const localFilename = await downloadAttachedFile(context, file, patientCode, i, cacheDir);
      if (localFilename) {
        const localPath = path.join(cacheDir, "files", patientCode, localFilename);
        const url = await uploadFile(localPath, key, contentTypeForExt(ext));
        await upsertPatientFile({
          patient_code:   patientCode,
          file_date_raw:  file.date ?? null,
          title:          file.title ?? null,
          file_group:     file.group ?? null,
          note:           file.note ?? null,
          file_type:      ext,
          minio_key:      key,
          file_url:       url,
          upload_status:  "uploaded",
          first_synced_at: new Date(),
          last_synced_at:  new Date(),
        });
      }
    } catch (err) {
      logger.warn(SVC, `File upload failed for ${patientCode}[${i}]: ${String(err)}`);
      await upsertPatientFile({
        patient_code:   patientCode,
        file_date_raw:  file.date ?? null,
        title:          file.title ?? null,
        file_group:     file.group ?? null,
        note:           file.note ?? null,
        file_type:      file.fileType ?? null,
        minio_key:      null,
        file_url:       null,
        upload_status:  "failed",
        first_synced_at: new Date(),
        last_synced_at:  new Date(),
      });
    }
  }
}

/** Import multiple patients. Returns summary stats. */
export async function importPatients(
  page: Page,
  context: BrowserContext,
  codes: string[],
): Promise<ImportSummary> {
  const summary: ImportSummary = { total: codes.length, passed: 0, failed: 0, errors: [] };
  for (const code of codes) {
    try {
      await importOnePatient(page, context, code);
      summary.passed++;
      logger.info(SVC, `✓ ${code}`);
    } catch (err) {
      summary.failed++;
      summary.errors.push({ code, error: String(err) });
      logger.error(SVC, `✗ ${code}`, err instanceof Error ? err : new Error(String(err)));
    }
  }
  return summary;
}

// ── Prescription import ────────────────────────────────────────────────────────

/** Import prescriptions from the list page (scrape list + detail → upsert). */
export async function importPrescriptions(
  page: Page,
  limit: number | "all",
): Promise<ImportSummary> {
  const listRows = await extractPrescriptionListRows(page);
  const rows     = limit === "all" ? listRows : listRows.slice(0, limit);
  const summary: ImportSummary = { total: rows.length, passed: 0, failed: 0, errors: [] };

  for (const listRow of rows) {
    const code = listRow.prescriptionCode;
    try {
      const detail = await scrapePrescDetailTyped(page, code);
      await upsertVietmisPrescription(listRow, detail);
      await upsertPrescriptionMedicines(code, detail.medicines);
      summary.passed++;
      logger.info(SVC, `✓ ${code}`);
    } catch (err) {
      summary.failed++;
      summary.errors.push({ code, error: String(err) });
      logger.error(SVC, `✗ ${code}`, err instanceof Error ? err : new Error(String(err)));
    }
  }
  return summary;
}

// ── Refresh (incremental) ──────────────────────────────────────────────────────

/**
 * Refresh recent patients (last N days) — upserts clients + vietmis for new/changed rows.
 *
 * collectRefreshRows() requires maxCode (highest code in DB) and cutoffPrefix.
 * This function derives them from `days` and passes a default empty maxCode so all
 * rows from the last N days are treated as new-or-recent.
 */
export async function refreshPatients(
  page: Page,
  context: BrowserContext,
  days: number,
  maxCode = "",
): Promise<ImportSummary> {
  // Compute cutoff prefix (BN + YYMMDD) for the given number of days ago
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - days);
  const yy = String(cutoffDate.getFullYear()).slice(2);
  const mm = String(cutoffDate.getMonth() + 1).padStart(2, "0");
  const dd = String(cutoffDate.getDate()).padStart(2, "0");
  const cutoffPrefix = `BN${yy}${mm}${dd}`;

  await sortByCreatedDateDesc(page);
  const rows = await collectRefreshRows(page, maxCode, cutoffPrefix);
  return importPatients(page, context, rows.map((r) => r.code));
}

// Re-export collectBnCodes for convenience (callers that need to get codes first)
export { collectBnCodes };
