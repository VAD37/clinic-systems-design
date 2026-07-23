/**
 * http-patient-files.ts — browser-free twin of `syncPatientFiles`.
 *
 * Patient profile images and attached files are plain cookie-authenticated
 * vietmis URLs — the browser path only ever did `context.request.get(url)` on
 * them (see vietmis-crawler/patient-detail `downloadImage` /
 * `downloadAttachedFile`). So there is no reason the HTTP ingestion path needs
 * Chromium to sync them: this module fetches the bytes over the vietmis-http
 * session (`VietmisClient.fetchAsset`) and uploads them straight to MinIO via
 * `uploadBuffer`, with the SAME URL/MinIO change-detection as the browser twin
 * (skip unchanged assets). It runs no browser and touches no disk.
 *
 * It is the file-download half of the dev `http-bootstrap` idempotency harness —
 * wiring it in lets dev fully exercise the MinIO round-trip without Playwright.
 * The production 5-min heartbeat (`incremental-prescription-refresh`) is left on
 * the lazy-Chromium `syncPatientFiles` path deliberately and unchanged.
 *
 * Dependencies are injected (not hard-imported) so the orchestration —
 * change-detection, the failed-file placeholder row, per-asset error isolation —
 * is unit-testable with fakes: no network, no DB, no MinIO.
 */

import { randomUUID } from "crypto";
import sharp from "sharp";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import type { CrawlerPatientProfile, VietmisPatientFileInsert } from "../../shared/schema";
import { shouldUploadPatientImage, type StoredPatientImageState } from "./patient-image-sync";
import {
  getPatientImageInfo,
  getPatientFileSourceUrls,
  updatePatientImage,
  updateClientProfilePhoto,
  upsertPatientFile,
} from "../db-sync/upsert-patients";
import { uploadBuffer, safeObjectKeyPart, contentTypeForExt } from "../db-sync/minio";
import { uploadPatientPhoto } from "../db-sync/noco-client";

const SVC = "crawler/http-patient-files";

/** Stored file row shape returned by `getPatientFileSourceUrls`. */
export interface StoredPatientFileRow {
  title:         string | null;
  file_date_raw: string | null;
  source_url:    string | null;
  minio_key:     string | null;
}

/**
 * Injected collaborators. Production wiring is `defaultHttpPatientFilesDeps`;
 * tests pass fakes. `fetchAsset` is `VietmisClient.fetchAsset` (cookie GET).
 */
export interface HttpPatientFilesDeps {
  fetchAsset:        (urlOrPath: string) => Promise<Buffer>;
  getImageInfo:      (code: string) => Promise<StoredPatientImageState | null>;
  getFileSourceUrls: (code: string) => Promise<StoredPatientFileRow[]>;
  uploadBuffer:      (buf: Buffer, key: string, contentType: string) => Promise<string>;
  updatePatientImage:(code: string, url: string, key: string) => Promise<void>;
  upsertPatientFile: (row: VietmisPatientFileInsert) => Promise<void>;
  /** Resize to a ≤1024px JPEG for the NocoDB profile-photo attachment. */
  makeThumbnail:     (buf: Buffer) => Promise<Buffer>;
  /** Upload the thumbnail to NocoDB storage → attachment JSON. */
  uploadProfilePhoto:(buf: Buffer, filename: string) => Promise<unknown[]>;
  /** Persist the NocoDB attachment JSON onto clients.profile_photo. */
  setProfilePhoto:   (clientId: string, attachmentJson: string) => Promise<void>;
}

/** Production wiring — real DB / MinIO / NocoDB backed by the injected fetcher. */
export function defaultHttpPatientFilesDeps(
  fetchAsset: (urlOrPath: string) => Promise<Buffer>,
): HttpPatientFilesDeps {
  return {
    fetchAsset,
    getImageInfo:       getPatientImageInfo,
    getFileSourceUrls:  getPatientFileSourceUrls,
    uploadBuffer,
    updatePatientImage,
    upsertPatientFile,
    makeThumbnail: (buf) =>
      sharp(buf)
        .resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toBuffer(),
    uploadProfilePhoto: uploadPatientPhoto,
    setProfilePhoto:    updateClientProfilePhoto,
  };
}

/**
 * Download + upload the patient's profile image and attached files over HTTP,
 * with the same change-detection as `syncPatientFiles` (skip when the vietmis
 * URL is unchanged and the asset is already in MinIO). Every asset is isolated:
 * one failure logs + (for files) records a `failed` placeholder row, never
 * aborting the rest — mirroring the browser twin's tolerance.
 */
export async function syncPatientFilesHttp(
  deps: HttpPatientFilesDeps,
  profile: CrawlerPatientProfile,
  code: string,
  clientId: string,
): Promise<void> {
  // ── Profile image ──────────────────────────────────────────────────────────
  if (profile.imageUrl) {
    try {
      const stored = await deps.getImageInfo(code);
      if (shouldUploadPatientImage(stored, profile.imageUrl)) {
        const key   = `patients/${code}/${randomUUID()}.jpg`;
        const bytes = await deps.fetchAsset(profile.imageUrl);
        const minioUrl = await deps.uploadBuffer(bytes, key, "image/jpeg");
        await deps.updatePatientImage(code, minioUrl, key);
        logger.info(SVC, `Image uploaded for ${code}`);

        // Thumbnail (≤1024px) → NocoDB → clients.profile_photo. Best-effort:
        // a NocoDB failure leaves profile_photo empty (image MinIO still synced).
        try {
          const thumb      = await deps.makeThumbnail(bytes);
          const attachment = await deps.uploadProfilePhoto(thumb, `${code}.jpg`);
          await deps.setProfilePhoto(clientId, JSON.stringify(attachment));
          logger.info(SVC, `Profile photo set for ${code}`);
        } catch (thumbErr) {
          logger.warn(SVC, `Profile photo failed for ${code}: ${String(thumbErr)}`);
        }
      } else {
        logger.info(SVC, `Image unchanged for ${code} — skipping download`);
      }
    } catch (err) {
      logger.warn(SVC, `Image sync failed for ${code}: ${String(err)}`);
    }
  }

  // ── Attached files ─────────────────────────────────────────────────────────
  const storedFiles = await deps.getFileSourceUrls(code);
  const storedByKey  = new Map(
    storedFiles.map((f) => [`${f.title ?? ""}|${f.file_date_raw ?? ""}`, f]),
  );

  const attachedFiles = profile.attachedFiles ?? [];
  for (let i = 0; i < attachedFiles.length; i++) {
    const file      = attachedFiles[i];
    // Stored source_url mirrors the browser twin: baseUrl + downloadPath, NOT
    // stripped, so change-detection compares apples to apples across both paths.
    const sourceUrl = config.vietmis.baseUrl + (file.downloadPath ?? "");
    const storedKey = `${file.title ?? ""}|${file.date ?? ""}`;
    const stored    = storedByKey.get(storedKey);

    const needsUpload = !stored?.minio_key || stored.source_url !== sourceUrl;
    if (!needsUpload) {
      logger.info(SVC, `File unchanged: ${file.title ?? "?"} for ${code} — skipping`);
      continue;
    }

    const ext  = file.fileType || "bin";
    const safe = safeObjectKeyPart(file.title ?? `file_${i}`);
    const key  = `patients/${code}/files/${randomUUID()}-${safe}.${ext}`;

    try {
      // Strip the &open=… browser-hint param for the actual GET (as the browser
      // twin does), but keep the un-stripped sourceUrl for change-detection.
      const cleanPath   = (file.downloadPath ?? "").replace(/[&?]open=\d+/g, "").replace(/\?&/, "?");
      const downloadUrl = config.vietmis.baseUrl + cleanPath;
      const bytes       = await deps.fetchAsset(downloadUrl);
      const fileUrl     = await deps.uploadBuffer(bytes, key, contentTypeForExt(ext));
      await deps.upsertPatientFile({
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
    } catch (err) {
      logger.warn(SVC, `File sync failed: ${file.title ?? "?"} for ${code}: ${String(err)}`);
      await deps.upsertPatientFile({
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
