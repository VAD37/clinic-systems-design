/**
 * migrate-patients.ts — Batch migration pipeline: scrape → MinIO upload → Postgres upsert.
 *
 * Pipeline per patient:
 *   1. Scrape CrawlerPatientProfile from /patient/{BN...}
 *   2. Sanitize all text fields
 *   3. Upload image to MinIO → store image_url / image_minio_key
 *   4. For each attached file: download → upload to MinIO → build file row
 *   5. Upsert vietmis_patients (two-phase: INSERT first, UPDATE image_url after MinIO)
 *   6. Upsert vietmis_patient_files (upload_status: "pending" → "uploaded" | "failed")
 *   7. Optionally delete local cache (--cleanup flag; default off for safety)
 *
 * CLI:
 *   npm run crawler -- --action=migrate-patients --limit=40 --batch-size=20
 *   npm run crawler -- --action=migrate-patients --from-page=4 --to-page=7 --cleanup
 *
 * Batch mode: codes are split into chunks of --batch-size (default 5).
 * Each chunk runs in parallel via Promise.allSettled — one failure never aborts the batch.
 */

import fs from "fs/promises";
import path from "path";
import type { BrowserContext, Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { query, closePool } from "../../db/client";
import { logger } from "../../shared/logger";
import { collectPatientListRows, scrapePatientProfile, sanitizeProfile, downloadImage, downloadAttachedFile } from "./patient-detail";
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

const SVC = "migrate-patients";
const EXPORTS_DIR = path.resolve("exports");
const CACHE_DIR   = path.join(EXPORTS_DIR, "migration-cache");

// ── Args ──────────────────────────────────────────────────────────────────────

function parseArgs(): Record<string, string> {
  return Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );
}

// ── DB upserts ─────────────────────────────────────────────────────────────────

async function upsertPatient(p: VietmisPatientInsert): Promise<void> {
  await query(
    `INSERT INTO vietmis_patients
       (patient_code, full_name, age_birth_raw, gender_raw, gender,
        phone_raw, phone_normalized, address, job, notes,
        image_url, image_minio_key, created_date_raw, last_exam_date_raw,
        first_synced_at, last_synced_at, raw_data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW(),NOW(),$15)
     ON CONFLICT (patient_code) DO UPDATE SET
       full_name        = EXCLUDED.full_name,
       age_birth_raw    = EXCLUDED.age_birth_raw,
       gender_raw       = EXCLUDED.gender_raw,
       gender           = EXCLUDED.gender,
       phone_raw        = EXCLUDED.phone_raw,
       phone_normalized = EXCLUDED.phone_normalized,
       address          = EXCLUDED.address,
       job              = EXCLUDED.job,
       notes            = EXCLUDED.notes,
       image_url           = COALESCE(EXCLUDED.image_url, vietmis_patients.image_url),
       image_minio_key     = COALESCE(EXCLUDED.image_minio_key, vietmis_patients.image_minio_key),
       created_date_raw    = COALESCE(EXCLUDED.created_date_raw, vietmis_patients.created_date_raw),
       last_exam_date_raw  = COALESCE(EXCLUDED.last_exam_date_raw, vietmis_patients.last_exam_date_raw),
       last_synced_at      = NOW(),
       raw_data            = EXCLUDED.raw_data`,
    [
      p.patient_code, p.full_name, p.age_birth_raw, p.gender_raw, p.gender,
      p.phone_raw, p.phone_normalized, p.address, p.job, p.notes,
      p.image_url, p.image_minio_key, p.created_date_raw, p.last_exam_date_raw, p.raw_data,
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

// ── Per-patient migration ──────────────────────────────────────────────────────

interface MigrateResult {
  patientCode:  string;
  ok:           boolean;
  imageUploaded: boolean;
  filesTotal:   number;
  filesUploaded: number;
  error?:       string;
}

async function migrateOnePatient(
  page: Page,
  context: BrowserContext,
  patientCode: string,
  cleanup: boolean,
  createdDateRaw:  string | null = null,
  lastExamDateRaw: string | null = null,
): Promise<MigrateResult> {
  const result: MigrateResult = {
    patientCode,
    ok: false,
    imageUploaded: false,
    filesTotal: 0,
    filesUploaded: 0,
  };

  try {
    // 1. Scrape + sanitize
    const raw     = await scrapePatientProfile(page, patientCode);
    const profile = sanitizeProfile(raw) as unknown as CrawlerPatientProfile;

    // 2. Download + upload image
    let imageUrl:      string | null = null;
    let imageMiniKey:  string | null = null;

    if (profile.imageUrl) {
      await fs.mkdir(path.join(CACHE_DIR, "images"), { recursive: true });
      const localFile = await downloadImage(context, profile.imageUrl, patientCode, CACHE_DIR);
      if (localFile) {
        const localPath  = path.join(CACHE_DIR, "images", localFile);
        const objectKey  = `patients/${patientCode}/profile.jpg`;
        try {
          imageUrl     = await uploadFile(localPath, objectKey, "image/jpeg");
          imageMiniKey = objectKey;
          result.imageUploaded = true;
          if (cleanup) await fs.rm(localPath, { force: true });
        } catch (uploadErr) {
          logger.warn(SVC, `Image upload failed for ${patientCode}: ${uploadErr instanceof Error ? uploadErr.message : String(uploadErr)}`);
        }
      }
    }

    // 3. Build DB patient row (phase A — insert with whatever image we have)
    const insert: VietmisPatientInsert = {
      patient_code:     patientCode,
      full_name:        (profile as any).name ?? "",
      age_birth_raw:    (profile as any).ageBirthRaw ?? (profile as any).ageBirth ?? null,
      gender_raw:       (profile as any).genderRaw ?? (profile as any).gender ?? null,
      gender:           parseGender((profile as any).genderRaw ?? (profile as any).gender ?? ""),
      phone_raw:        (profile as any).phoneRaw ?? (profile as any).phone ?? null,
      phone_normalized: normalizePhone((profile as any).phoneRaw ?? (profile as any).phone ?? ""),
      address:          (profile as any).address || null,
      job:              (profile as any).job || null,
      notes:            (profile as any).notes || null,
      image_url:          imageUrl,
      image_minio_key:    imageMiniKey,
      created_date_raw:   createdDateRaw,
      last_exam_date_raw: lastExamDateRaw,
      first_synced_at:    new Date(),
      last_synced_at:     new Date(),
      raw_data:           profile,
    };

    await upsertPatient(insert);

    // 4. Process attached files
    const files = (profile as any).attachedFiles ?? [];
    result.filesTotal = files.length;

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      // Phase A: insert with upload_status=pending
      const fileInsert: VietmisPatientFileInsert = {
        patient_code:    patientCode,
        file_date_raw:   f.date || null,
        title:           f.title || null,
        file_group:      f.group || null,
        note:            f.note || null,
        file_type:       f.fileType || null,
        minio_key:       null,
        file_url:        null,
        upload_status:   "pending",
        first_synced_at: new Date(),
        last_synced_at:  new Date(),
      };
      await upsertPatientFile(fileInsert);

      // Phase B: download + upload
      try {
        const localFile = await downloadAttachedFile(context, f, patientCode, i, CACHE_DIR);
        if (localFile) {
          const localPath  = path.join(CACHE_DIR, "files", patientCode, localFile);
          const ext        = f.fileType || "bin";
          const safeTitle  = safeObjectKeyPart(f.title || `file-${i + 1}`);
          const objectKey  = `patients/${patientCode}/files/${String(i + 1).padStart(2, "0")}-${safeTitle}.${ext}`;
          const fileUrl    = await uploadFile(localPath, objectKey, contentTypeForExt(ext));

          // Update DB with URL
          fileInsert.minio_key     = objectKey;
          fileInsert.file_url      = fileUrl;
          fileInsert.upload_status = "uploaded";
          await upsertPatientFile(fileInsert);
          result.filesUploaded++;

          if (cleanup) await fs.rm(localPath, { force: true });
        }
      } catch (fileErr) {
        logger.warn(SVC, `File[${i}] upload failed for ${patientCode}: ${fileErr instanceof Error ? fileErr.message : String(fileErr)}`);
        fileInsert.upload_status = "failed";
        await upsertPatientFile(fileInsert);
      }
    }

    result.ok = true;
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    logger.error(SVC, `Failed: ${patientCode}`, { error: result.error });
  }

  return result;
}

// ── Batch runner ──────────────────────────────────────────────────────────────

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ── Main export ───────────────────────────────────────────────────────────────

export async function crawlerMigratePatients(): Promise<void> {
  const start = Date.now();
  const args  = parseArgs();

  const limit     = args.limit      ? Number.parseInt(args.limit,      10) : null;
  const batchSize = args["batch-size"] ? Number.parseInt(args["batch-size"], 10) : 5;
  const fromPage  = args["from-page"]  ? Number.parseInt(args["from-page"],  10) : undefined;
  const toPage    = args["to-page"]    ? Number.parseInt(args["to-page"],    10) : undefined;
  const cleanup   = args.cleanup === "true";

  logger.info(SVC, `Starting migration | limit=${limit ?? "all"} batchSize=${batchSize} cleanup=${cleanup}`);

  await fs.mkdir(CACHE_DIR, { recursive: true });
  await ensureBucket();

  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  // Collect patient list rows (with date fields) or parse from --codes arg
  const rows: PatientListRow[] = args.codes
    ? args.codes.split(",").map((c) => c.trim()).filter(Boolean)
        .map((code) => ({ code, createdDateRaw: "", lastExamDateRaw: "" }))
    : await collectPatientListRows(page, limit ?? undefined, fromPage, toPage);

  if (rows.length === 0) {
    logger.warn(SVC, "No BN codes found — nothing to migrate.");
    await closeBrowser();
    await closePool();
    return;
  }

  logger.info(SVC, `Migrating ${rows.length} patient(s) in batches of ${batchSize}...`);

  const batches = chunk(rows, batchSize);
  const allResults: MigrateResult[] = [];

  for (let bi = 0; bi < batches.length; bi++) {
    const batch    = batches[bi];
    const batchNum = bi + 1;
    logger.info(SVC, `Batch ${batchNum}/${batches.length}: ${batch.map((r) => r.code).join(", ")}`);

    // Each patient in the batch scrapes sequentially on the same page
    // (Playwright page is not thread-safe — we serialize within each batch)
    for (const row of batch) {
      const { code, createdDateRaw, lastExamDateRaw } = row;
      const r = await migrateOnePatient(page, context, code, cleanup,
        createdDateRaw || null, lastExamDateRaw || null);
      allResults.push(r);
      logger.info(
        SVC,
        `  ${r.ok ? "✓" : "✗"} ${r.patientCode} | image=${r.imageUploaded} files=${r.filesUploaded}/${r.filesTotal}${r.error ? " ERR: " + r.error : ""}`,
      );
    }
  }

  // ── Summary ─────────────────────────────────────────────────────────────────
  const passed  = allResults.filter((r) => r.ok).length;
  const failed  = allResults.filter((r) => !r.ok).length;
  const imgOk   = allResults.filter((r) => r.imageUploaded).length;
  const filesOk = allResults.reduce((s, r) => s + r.filesUploaded, 0);

  const durationMs = Date.now() - start;
  logger.info(SVC, `\n${"─".repeat(50)}`);
  logger.info(SVC, `Done in ${(durationMs / 1000).toFixed(1)}s`);
  logger.info(SVC, `Patients : ${passed} ok, ${failed} failed / ${rows.length} total`);
  logger.info(SVC, `Images   : ${imgOk} uploaded`);
  logger.info(SVC, `Files    : ${filesOk} uploaded`);
  logger.info(SVC, "─".repeat(50));

  await closeBrowser();
  await closePool();

  if (failed > 0) process.exit(1);
}
