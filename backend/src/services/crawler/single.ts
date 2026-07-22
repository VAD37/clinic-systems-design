/**
 * single.ts — Per-patient and per-prescription sync pipeline.
 *
 * This is the ONLY file that imports from both vietmis-crawler and db-sync.
 * Each function is a complete pipeline: scrape → upsert → file sync.
 *
 * Design:
 *   - vietmis-crawler returns typed data (no DB knowledge)
 *   - db-sync receives typed data (no Playwright knowledge)
 *   - This file owns Page + BrowserContext and wires them together
 *   - Files are downloaded and uploaded inline, per patient, while context is available
 *   - Change detection: compares vietmis URL vs stored image_url_vietmis / source_url
 *     to avoid re-downloading unchanged files
 */

import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import sharp from "sharp";
import type { Page, BrowserContext } from "playwright";
import { logger } from "../../shared/logger";
import { config } from "../../shared/config";
import { query } from "../../db/client";
import type { CrawlerPatientProfile, CrawlerFileAttachment } from "../../shared/schema";

// ── vietmis-crawler imports ────────────────────────────────────────────────────
import {
  scrapePatientProfile,
  sanitizeProfile,
  downloadImage,
  downloadAttachedFile,
  type PatientProfile,
} from "../vietmis-crawler/patient-detail";
import { normalizePhone, parseViDate } from "../vietmis-crawler/parse-utils";
import { scrapePrescDetailTyped } from "../vietmis-crawler/prescription-detail";
import type {
  CrawlerPrescriptionListRow,
  CrawlerPrescriptionDetail,
} from "../../shared/schema";
import { getBrowserContext, closeBrowser } from "../vietmis-crawler/browser";
import { getLoggedInPage } from "../vietmis-crawler/auth";

// ── db-sync imports ────────────────────────────────────────────────────────────
import {
  upsertClientFromProfile,
  upsertVietmisPatient,
  hasHealthyPatientClientLink,
  forcePatientClientLink,
  updatePatientImage,
  updateClientProfilePhoto,
  upsertPatientFile,
  getPatientImageInfo,
  getPatientFileSourceUrls,
} from "../db-sync/upsert-patients";
import { uploadPatientPhoto } from "../db-sync/noco-client";
import {
  upsertVietmisPrescription,
  upsertPrescriptionMedicines,
} from "../db-sync/upsert-prescriptions";
import {
  uploadFile,
  safeObjectKeyPart,
  contentTypeForExt,
} from "../db-sync/minio";
import { shouldUploadPatientImage } from "./patient-image-sync";

const SVC = "crawler/single";

// ── Type conversion ────────────────────────────────────────────────────────────

/**
 * Convert PatientProfile (vietmis-crawler internal) → CrawlerPatientProfile (shared schema).
 *
 * PatientProfile uses browser-side field names (patientId, ageBirth, gender, phone).
 * CrawlerPatientProfile uses canonical names (patientCode, ageBirthRaw, genderRaw, phoneRaw).
 *
 * createdDateRaw / lastExamDateRaw come from the list page — pass them in when available
 * (e.g. from collectRefreshRows). Leave empty when doing a profile-only scrape.
 */
function toSchemaProfile(
  p: PatientProfile,
  code: string,
  opts: { createdDateRaw?: string; lastExamDateRaw?: string } = {},
): CrawlerPatientProfile {
  const derivedLastExamDateRaw = deriveLastExamDateRaw(p);
  const lastExamDateRaw = (opts.lastExamDateRaw ?? "").trim() || derivedLastExamDateRaw;

  return {
    patientCode:     code,
    name:            p.name,
    ageBirthRaw:     p.ageBirth,
    genderRaw:       p.gender,
    phoneRaw:        p.phone,
    phoneNormalized: normalizePhone(p.phone),
    address:         p.address,
    job:             p.job,
    notes:           p.notes,
    imageUrl:        p.imageUrl,
    attachedFiles:   p.attachedFiles as unknown as CrawlerFileAttachment[],
    exams:           p.exams,
    qualityIssues:   p.qualityIssues,
    createdDateRaw:  opts.createdDateRaw  ?? "",
    lastExamDateRaw,
  };
}

/**
 * Derive latest exam date from GET /patient/{BN...} exam history table.
 * Returns raw DD/MM/YYYY for schema storage; returns "" when no valid date exists.
 */
function deriveLastExamDateRaw(p: PatientProfile): string {
  const best = (p.exams ?? []).reduce<{ raw: string; time: number } | null>((current, exam) => {
    const raw = (exam.date ?? "").trim();
    const d = parseViDate(raw);
    if (!d) return current;
    if (!current || d.getTime() > current.time) {
      return { raw, time: d.getTime() };
    }
    return current;
  }, null);

  return best?.raw ?? "";
}

// ── Patient sync ───────────────────────────────────────────────────────────────

export type SyncOpts = {
  /** createdDateRaw / lastExamDateRaw from list page (pass when available) */
  createdDateRaw?:  string;
  lastExamDateRaw?: string;
};

/**
 * Lazily provide an authenticated BrowserContext for file downloads. The HTTP
 * ingestion path passes a provider that boots Chromium ONLY at the first actual
 * download (see scheduler/incremental-prescription-refresh) — so an unchanged
 * patient triggers no browser launch. The Playwright path passes a provider
 * that just returns the context it already holds.
 */
export type ContextProvider = () => Promise<BrowserContext>;

/**
 * WRITE CORE (no fetch, no downloads): upsert client + vietmis_patients, with the
 * in-run patient-client link self-heal. Takes an already-fetched, sanitized
 * CrawlerPatientProfile — so the Playwright path (scrapePatientProfile) and the
 * HTTP path (VietmisClient.getPatientProfile) feed the identical struct here.
 * Returns the clientId (needed for the profile-photo write in syncPatientFiles).
 */
export async function writeOnePatientProfile(
  profile: CrawlerPatientProfile,
  code: string,
): Promise<{ clientId: string }> {
  // 1. Upsert client (must come first — provides clientId FK)
  let clientId = await upsertClientFromProfile(profile);

  // 2. Upsert vietmis_patients (stores image_url_vietmis for change detection)
  await upsertVietmisPatient(profile, clientId);

  // 2b. Safety self-heal: if patient-client link is missing/broken, retry immediately
  // in the same crawl run while we already have fresh GET /patient/{BN...} data.
  let linkHealthy = await hasHealthyPatientClientLink(code);
  if (!linkHealthy) {
    logger.warn(SVC, `Detected broken patient-client link for ${code}; running immediate repair`);
    clientId = await upsertClientFromProfile(profile);
    await upsertVietmisPatient(profile, clientId);
    await forcePatientClientLink(code, clientId);
    linkHealthy = await hasHealthyPatientClientLink(code);
    if (!linkHealthy) {
      throw new Error(`patient-client link repair failed for ${code}`);
    }
    logger.info(SVC, `Patient-client link repaired for ${code}`);
  }

  return { clientId };
}

/**
 * Download + upload the patient's profile image and attached files, with the
 * same URL/MinIO change-detection as before (skips unchanged assets). The
 * BrowserContext is obtained through `getContext` and requested ONLY right
 * before a download that actually has to run — so a patient whose image and
 * files are all unchanged never forces a Chromium boot on the HTTP path.
 */
export async function syncPatientFiles(
  getContext: ContextProvider,
  profile: CrawlerPatientProfile,
  code: string,
  clientId: string,
): Promise<void> {
  // Profile image — only download/upload if URL changed or not yet in MinIO
  if (profile.imageUrl) {
    try {
      const stored = await getPatientImageInfo(code);
      const needsUpload = shouldUploadPatientImage(stored, profile.imageUrl);
      if (needsUpload) {
        const key      = `patients/${code}/${randomUUID()}.jpg`;
        const cacheDir = config.cache.dir;
        const context  = await getContext();
        const filename = await downloadImage(context, profile.imageUrl, code, cacheDir);
        if (filename) {
          const localPath = path.join(cacheDir, "images", filename);
          const minioUrl  = await uploadFile(localPath, key, "image/jpeg");
          await updatePatientImage(code, minioUrl, key);
          logger.info(SVC, `Image uploaded for ${code}`);

          // Generate thumbnail (max 1024px) → upload to NocoDB → set profile_photo
          try {
            const original   = await fs.readFile(localPath);
            const thumbBuf   = await sharp(original)
              .resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
              .jpeg({ quality: 85 })
              .toBuffer();
            const attachment = await uploadPatientPhoto(thumbBuf, `${code}.jpg`);
            await updateClientProfilePhoto(clientId, JSON.stringify(attachment));
            logger.info(SVC, `Profile photo set for ${code}`);
          } catch (thumbErr) {
            logger.warn(SVC, `Profile photo failed for ${code}: ${String(thumbErr)}`);
          }
        }
      } else {
        logger.info(SVC, `Image unchanged for ${code} — skipping download`);
      }
    } catch (err) {
      logger.warn(SVC, `Image sync failed for ${code}: ${String(err)}`);
    }
  }

  // Attached files — only download/upload if source URL changed or not yet in MinIO
  const storedFiles = await getPatientFileSourceUrls(code);
  const storedByKey = new Map(
    storedFiles.map((f) => [`${f.title ?? ""}|${f.file_date_raw ?? ""}`, f]),
  );

  const attachedFiles = profile.attachedFiles ?? [];
  for (let i = 0; i < attachedFiles.length; i++) {
    const file = attachedFiles[i];
    const sourceUrl = config.vietmis.baseUrl + (file.downloadPath ?? "");
    const storedKey = `${file.title ?? ""}|${file.date ?? ""}`;
    const stored    = storedByKey.get(storedKey);

    const needsUpload = !stored?.minio_key || stored.source_url !== sourceUrl;
    if (!needsUpload) {
      logger.info(SVC, `File unchanged: ${file.title ?? "?"} for ${code} — skipping`);
      continue;
    }

    const ext   = file.fileType ?? "bin";
    const safe  = safeObjectKeyPart(file.title ?? `file_${i}`);
    const key   = `patients/${code}/files/${randomUUID()}-${safe}.${ext}`;

    try {
      const cacheDir = config.cache.dir;
      const context  = await getContext();
      const filename = await downloadAttachedFile(context, file as never, code, i, cacheDir);
      if (filename) {
        const localPath = path.join(cacheDir, "files", code, filename);
        const fileUrl   = await uploadFile(localPath, key, contentTypeForExt(ext));
        await upsertPatientFile({
          patient_code:    code,
          file_date_raw:   file.date ?? null,
          title:           file.title ?? null,
          file_group:      file.group ?? null,
          note:            file.note ?? null,
          file_type:       ext,
          source_url:      sourceUrl,
          minio_key:       key,
          file_url:        fileUrl,
          upload_status:   "uploaded",
          first_synced_at: new Date(),
          last_synced_at:  new Date(),
        });
        logger.info(SVC, `File uploaded: ${file.title ?? "?"} for ${code}`);
      }
    } catch (err) {
      logger.warn(SVC, `File sync failed: ${file.title ?? "?"} for ${code}: ${String(err)}`);
      await upsertPatientFile({
        patient_code:    code,
        file_date_raw:   file.date ?? null,
        title:           file.title ?? null,
        file_group:      file.group ?? null,
        note:            file.note ?? null,
        file_type:       ext,
        source_url:      sourceUrl,
        minio_key:       null,
        file_url:        null,
        upload_status:   "failed",
        first_synced_at: new Date(),
        last_synced_at:  new Date(),
      });
    }
  }
}

/**
 * Sync one patient: scrape profile → upsert to DB → sync image + attached files inline.
 *
 * Image and file downloads are skipped when the stored vietmis URL has not changed
 * (change detection via image_url_vietmis / source_url columns).
 *
 * This is the Playwright path — it already holds the context, so it feeds a
 * provider that returns it directly. The HTTP ingestion path reuses the same
 * writeOnePatientProfile + syncPatientFiles cores with a lazy context provider.
 */
export async function syncOnePatient(
  page: Page,
  context: BrowserContext,
  code: string,
  opts: SyncOpts = {},
): Promise<void> {
  // 1. Scrape + sanitize (vietmis-crawler — no DB)
  const raw     = await scrapePatientProfile(page, code);
  const cleaned = sanitizeProfile(raw);
  const profile = toSchemaProfile(cleaned, code, opts);

  const { clientId } = await writeOnePatientProfile(profile, code);
  await syncPatientFiles(() => Promise.resolve(context), profile, code, clientId);
}

// ── Prescription sync ──────────────────────────────────────────────────────────

/**
 * WRITE CORE (no fetch): upsert vietmis_prescriptions + medicines from an
 * already-fetched detail. Both the Playwright path (scrapePrescDetailTyped) and
 * the HTTP path (VietmisClient.getPrescriptionDetail) return the identical
 * CrawlerPrescriptionDetail, so they share this writer.
 */
export async function writeOnePrescription(
  listRow: CrawlerPrescriptionListRow,
  detail: CrawlerPrescriptionDetail,
): Promise<void> {
  await upsertVietmisPrescription(listRow, detail);
  await upsertPrescriptionMedicines(listRow.prescriptionCode, detail.medicines);
}

/**
 * Sync one prescription: scrape detail page → upsert vietmis_prescriptions + medicines.
 * No file downloads for prescriptions. Playwright path — fetch via page, then the
 * shared write core.
 */
export async function syncOnePrescription(
  page: Page,
  listRow: CrawlerPrescriptionListRow,
): Promise<void> {
  const detail = await scrapePrescDetailTyped(page, listRow.prescriptionCode);
  await writeOnePrescription(listRow, detail);
}

/**
 * Re-fetch and re-sync a single prescription by code using a fresh browser session.
 *
 * Logs in then issues a direct GET /presc/{code} — no list-page scanning needed.
 * Updates medicines, diagnosis, and reason_for_visit in the DB.
 * Caller should fall back to cached DB data if this returns false.
 *
 * Returns `true` if the re-sync succeeded, `false` on any error.
 */
export async function refreshOnePrescriptionByCode(
  prescriptionCode: string,
): Promise<boolean> {
  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  try {
    const detail = await scrapePrescDetailTyped(page, prescriptionCode);

    // Update fields from the detail page.
    // next_exam_date_raw / next_exam_date_at: use detail revisitDateRaw when non-empty
    //   (COALESCE preserves existing value if detail returns empty string).
    // created_date_raw intentionally excluded: detail page has no time component.
    await query(
      `UPDATE vietmis_prescriptions
          SET diagnosis          = COALESCE(NULLIF($2, ''), diagnosis),
              reason_for_visit   = COALESCE(NULLIF($3, ''), reason_for_visit),
              next_exam_date_raw = COALESCE(NULLIF($4, ''), next_exam_date_raw),
              next_exam_date_at  = CASE
                WHEN $4::text IS NOT NULL AND $4::text != ''
                     AND $4::text ~ '^\\d{1,2}/\\d{1,2}/\\d{4}$'
                -- F6: accept single-digit day/month in revisit date refresh.
                THEN to_timestamp($4::text, 'DD/MM/YYYY')
                ELSE next_exam_date_at
              END,
              doctor_name        = COALESCE(NULLIF($5, ''), doctor_name),
              last_synced_at     = NOW()
        WHERE prescription_code = $1`,
      [
        prescriptionCode,
        detail.diagnosis         || null,
        detail.reasonForVisit    || null,
        detail.revisitDateRaw    || null,
        detail.doctorName        || null,
      ],
    );
    await upsertPrescriptionMedicines(prescriptionCode, detail.medicines);

    logger.info(SVC, `refreshOnePrescriptionByCode: re-synced ${prescriptionCode}`);
    return true;
  } catch (err) {
    logger.warn(SVC, `refreshOnePrescriptionByCode: failed for ${prescriptionCode}`, { err: String(err) });
    return false;
  } finally {
    await closeBrowser();
  }
}

// ── Summary helpers ────────────────────────────────────────────────────────────

export type SyncSummary = {
  total:  number;
  passed: number;
  failed: number;
  errors: Array<{ code: string; error: string }>;
};

export function emptySummary(total: number): SyncSummary {
  return { total, passed: 0, failed: 0, errors: [] };
}
