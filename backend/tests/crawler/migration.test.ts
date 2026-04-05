/**
 * migration.test.ts — Integration test: migrate 40 patients via scrape + MinIO + Postgres.
 *
 * Collects BN codes, scrapes patient profiles, uploads images/files to MinIO,
 * upserts to Postgres, and asserts DB state.
 */

import { describe, test, expect, afterAll } from "vitest";
import { getPool, closePool, query } from "../../src/db/client";
import { getBrowserContext, closeBrowser } from "../../src/services/vietmis-crawler/browser";
import { getLoggedInPage } from "../../src/services/vietmis-crawler/auth";
import { collectBnCodes, scrapePatientProfile, sanitizeProfile, downloadImage, downloadAttachedFile } from "../../src/services/vietmis-crawler/patient-detail";
import { ensureBucket, uploadFile, contentTypeForExt, safeObjectKeyPart } from "../../src/services/db-sync/minio";
import { parseGender, normalizePhone } from "../../src/services/vietmis-crawler/parse-utils";
import { logger } from "../../src/shared/logger";
import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import type { VietmisPatientInsert, VietmisPatientFileInsert, CrawlerPatientProfile } from "../../src/shared/schema";
import type { Page, BrowserContext } from "playwright";

const TOTAL = 40;
const BATCH_SIZE = 20;
const CACHE_DIR = path.resolve("exports/migration-cache");
const SVC = "migration-test";

// ── DB upserts ────────────────────────────────────────────────────────────────

async function upsertPatient(p: VietmisPatientInsert): Promise<void> {
  await query(
    `INSERT INTO vietmis_patients
       (patient_code, full_name, age_birth_raw, gender_raw, gender,
        phone_raw, phone_normalized, address, job, notes,
        image_url, image_minio_key, first_synced_at, last_synced_at, raw_data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW(),NOW(),$13)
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
       image_url        = COALESCE(EXCLUDED.image_url, vietmis_patients.image_url),
       image_minio_key  = COALESCE(EXCLUDED.image_minio_key, vietmis_patients.image_minio_key),
       last_synced_at   = NOW(),
       raw_data         = EXCLUDED.raw_data`,
    [
      p.patient_code, p.full_name, p.age_birth_raw, p.gender_raw, p.gender,
      p.phone_raw, p.phone_normalized, p.address, p.job, p.notes,
      p.image_url, p.image_minio_key, p.raw_data,
    ],
  );
}

async function upsertFile(f: VietmisPatientFileInsert): Promise<void> {
  await query(
    `INSERT INTO vietmis_patient_files
       (patient_code, file_date_raw, title, file_group, note, file_type,
        minio_key, file_url, upload_status, first_synced_at, last_synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW(),NOW())
     ON CONFLICT (patient_code, title, file_date_raw) DO UPDATE SET
       minio_key      = COALESCE(EXCLUDED.minio_key, vietmis_patient_files.minio_key),
       file_url       = COALESCE(EXCLUDED.file_url,  vietmis_patient_files.file_url),
       upload_status  = EXCLUDED.upload_status,
       last_synced_at = NOW()`,
    [
      f.patient_code, f.file_date_raw, f.title, f.file_group, f.note, f.file_type,
      f.minio_key, f.file_url, f.upload_status,
    ],
  );
}

// ── Per-patient migration ─────────────────────────────────────────────────────

interface PatientResult {
  code: string;
  ok: boolean;
  hasImage: boolean;
  imageUploaded: boolean;
  filesTotal: number;
  filesUploaded: number;
  error?: string;
}

async function migrateOne(
  page: Page,
  context: BrowserContext,
  code: string,
): Promise<PatientResult> {
  const r: PatientResult = { code, ok: false, hasImage: false, imageUploaded: false, filesTotal: 0, filesUploaded: 0 };
  try {
    const raw = await scrapePatientProfile(page, code);
    const profile = sanitizeProfile(raw) as unknown as CrawlerPatientProfile;
    const anyP = profile as any;

    await fs.mkdir(CACHE_DIR, { recursive: true });

    // Image
    let imageUrl: string | null = null;
    let imageMiniKey: string | null = null;
    r.hasImage = !!anyP.imageUrl;
    if (anyP.imageUrl) {
      const local = await downloadImage(context, anyP.imageUrl, code, CACHE_DIR);
      if (local) {
        const lp = path.join(CACHE_DIR, "images", local);
        const key = `patients/${code}/${randomUUID()}.jpg`;
        try { imageUrl = await uploadFile(lp, key, "image/jpeg"); imageMiniKey = key; r.imageUploaded = true; }
        catch (e) { logger.warn(SVC, `Image upload ${code}: ${e}`); }
      }
    }

    // Patient row
    await upsertPatient({
      patient_code: code,
      full_name: anyP.name ?? "",
      age_birth_raw: anyP.ageBirthRaw ?? anyP.ageBirth ?? null,
      gender_raw: anyP.genderRaw ?? anyP.gender ?? null,
      gender: parseGender(anyP.genderRaw ?? anyP.gender ?? ""),
      phone_raw: anyP.phoneRaw ?? anyP.phone ?? null,
      phone_normalized: normalizePhone(anyP.phoneRaw ?? anyP.phone ?? ""),
      address: anyP.address || null,
      job: anyP.job || null,
      notes: anyP.notes || null,
      image_url: imageUrl,
      image_minio_key: imageMiniKey,
      image_url_vietmis: null,
      created_date_raw: null,
      last_exam_date_raw: null,
      first_synced_at: new Date(),
      last_synced_at: new Date(),
      raw_data: profile,
    });

    // Files
    const files = anyP.attachedFiles ?? [];
    r.filesTotal = files.length;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const base: VietmisPatientFileInsert = {
        patient_code: code, file_date_raw: f.date || null, title: f.title || null,
        file_group: f.group || null, note: f.note || null, file_type: f.fileType || null,
        source_url: null, minio_key: null, file_url: null, upload_status: "pending",
        first_synced_at: new Date(), last_synced_at: new Date(),
      };
      await upsertFile(base);
      try {
        const local = await downloadAttachedFile(context, f, code, i, CACHE_DIR);
        if (local) {
          const lp = path.join(CACHE_DIR, "files", code, local);
          const ext = f.fileType || "bin";
          const key = `patients/${code}/files/${randomUUID()}-${safeObjectKeyPart(f.title || `f${i + 1}`)}.${ext}`;
          const url = await uploadFile(lp, key, contentTypeForExt(ext));
          await upsertFile({ ...base, minio_key: key, file_url: url, upload_status: "uploaded" });
          r.filesUploaded++;
        }
      } catch {
        await upsertFile({ ...base, upload_status: "failed" });
      }
    }

    r.ok = true;
  } catch (err) {
    r.error = err instanceof Error ? err.message : String(err);
  }
  return r;
}

// ── Test ──────────────────────────────────────────────────────────────────────

describe("migration-40", () => {
  afterAll(async () => {
    await closeBrowser();
    await closePool();
  });

  test("migrate 40 patients to DB via scrape + MinIO", async () => {
    await ensureBucket();

    const context = await getBrowserContext();
    const page = await getLoggedInPage(context);

    // Collect codes
    const codes = await collectBnCodes(page, TOTAL);
    expect(codes.length).toBeGreaterThan(0);

    const actualTotal = Math.min(codes.length, TOTAL);
    const raw = codes.slice(0, actualTotal);

    // Skip already-migrated patients
    const existingRes = await query<{ patient_code: string }>(
      "SELECT patient_code FROM vietmis_patients WHERE patient_code = ANY($1::text[]) AND full_name IS NOT NULL",
      [raw],
    );
    const alreadyDone = new Set(existingRes.rows.map((r) => r.patient_code));
    const sliced = raw.filter((c) => !alreadyDone.has(c));

    if (sliced.length === 0) {
      // All already migrated — just verify DB state
      const dbCount = await query<{ count: string }>(
        "SELECT COUNT(*) AS count FROM vietmis_patients WHERE patient_code = ANY($1::text[])",
        [raw],
      );
      expect(Number(dbCount.rows[0]?.count ?? 0)).toBeGreaterThanOrEqual(actualTotal);
      return;
    }

    // Split into batches
    const batches: string[][] = [];
    for (let i = 0; i < sliced.length; i += BATCH_SIZE) batches.push(sliced.slice(i, i + BATCH_SIZE));

    const results: PatientResult[] = [];

    for (const batch of batches) {
      for (const code of batch) {
        const r = await migrateOne(page, context, code);
        results.push(r);
      }
    }

    // Post-migration assertions
    const pool = getPool();

    const dbCount = await pool.query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM vietmis_patients WHERE patient_code = ANY($1::text[])",
      [sliced],
    );
    const dbRows = Number(dbCount.rows[0]?.count ?? 0);
    expect(dbRows).toBe(actualTotal);

    const withImages = results.filter((r) => r.hasImage);
    if (withImages.length > 0) {
      const imgInDb = await pool.query<{ count: string }>(
        "SELECT COUNT(*) AS count FROM vietmis_patients WHERE patient_code = ANY($1::text[]) AND image_url IS NOT NULL",
        [withImages.map((r) => r.code)],
      );
      const imgDbCount = Number(imgInDb.rows[0]?.count ?? 0);
      expect(imgDbCount).toBe(withImages.length);
    }

    const withFiles = results.filter((r) => r.filesTotal > 0);
    if (withFiles.length > 0) {
      const fileRows = await pool.query<{ count: string }>(
        "SELECT COUNT(*) AS count FROM vietmis_patient_files WHERE patient_code = ANY($1::text[])",
        [withFiles.map((r) => r.code)],
      );
      expect(Number(fileRows.rows[0]?.count ?? 0)).toBeGreaterThan(0);
    }
  }, 300_000);
});
