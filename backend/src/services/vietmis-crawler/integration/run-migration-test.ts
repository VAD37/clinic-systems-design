/**
 * run-migration-test.ts — Integration test: migrate 40 patients in 2 batches.
 *
 * What this test validates:
 *   - Collects 40 BN codes from the patient list (first 40 at max page size)
 *   - Splits into 2 batches of 20
 *   - Scrapes, uploads to MinIO, upserts to Postgres for each patient
 *   - Does NOT clean up local cache (--no-cleanup is default for tests)
 *   - After all batches: asserts 40 rows exist in vietmis_patients
 *   - Asserts patients with images have a non-null image_url
 *   - Asserts vietmis_patient_files rows exist for patients with attachments
 *   - Prints a summary table
 *
 * CLI:
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-migration-test.ts
 *
 * To run fewer patients for a quicker smoke test:
 *   npx tsx --env-file=../.env ... --limit=10 --batch-size=5
 */

import { getPool, closePool } from "../../../db/client";
import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage } from "../auth";
import { collectBnCodes, scrapePatientProfile, sanitizeProfile, downloadImage, downloadAttachedFile } from "../patient-detail";
import { ensureBucket, uploadFile, contentTypeForExt, safeObjectKeyPart } from "../../db-sync/minio";
import { parseGender, normalizePhone } from "../parse-utils";
import { query } from "../../../db/client";
import { logger } from "../../../shared/logger";
import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import type { VietmisPatientInsert, VietmisPatientFileInsert, CrawlerPatientProfile } from "../../../shared/schema";
import { requireTestDatabase } from "../../../shared/test-guard";

// ── Safety guard ──────────────────────────────────────────────────────────────

requireTestDatabase("cross-env DB_NAME=clinic_test npx tsx src/services/vietmis-crawler/integration/run-migration-test.ts");

const SVC       = "migration-test";
const CACHE_DIR = path.resolve("exports/migration-cache");

// ── Args ──────────────────────────────────────────────────────────────────────

const argv = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v ?? "true"];
  }),
);
const TOTAL      = argv.limit      ? Number.parseInt(argv.limit,      10) : 40;
const BATCH_SIZE = argv["batch-size"] ? Number.parseInt(argv["batch-size"], 10) : 20;

// ── Assertion helper ──────────────────────────────────────────────────────────

let failCount = 0;
function check(label: string, pass: boolean, detail = ""): boolean {
  const icon = pass ? "PASS" : "FAIL";
  console.log(`  [${icon}] ${label}${detail ? " | " + detail : ""}`);
  if (!pass) failCount++;
  return pass;
}

// ── DB upserts (same as migrate-patients.ts) ───────────────────────────────────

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

// ── Per-patient migration (no cleanup for test) ───────────────────────────────

interface PatientResult {
  code:          string;
  ok:            boolean;
  hasImage:      boolean;
  imageUploaded: boolean;
  filesTotal:    number;
  filesUploaded: number;
  error?:        string;
}

async function migrateOne(
  page: import("playwright").Page,
  context: import("playwright").BrowserContext,
  code: string,
): Promise<PatientResult> {
  const r: PatientResult = { code, ok: false, hasImage: false, imageUploaded: false, filesTotal: 0, filesUploaded: 0 };
  try {
    const raw     = await scrapePatientProfile(page, code);
    const profile = sanitizeProfile(raw) as unknown as CrawlerPatientProfile;
    const anyP    = profile as any;

    await fs.mkdir(CACHE_DIR, { recursive: true });

    // Image
    let imageUrl: string | null = null;
    let imageMiniKey: string | null = null;
    r.hasImage = !!anyP.imageUrl;
    if (anyP.imageUrl) {
      const local = await downloadImage(context, anyP.imageUrl, code, CACHE_DIR);
      if (local) {
        const lp  = path.join(CACHE_DIR, "images", local);
        const key = `patients/${code}/${randomUUID()}.jpg`;
        try { imageUrl = await uploadFile(lp, key, "image/jpeg"); imageMiniKey = key; r.imageUploaded = true; }
        catch (e) { logger.warn(SVC, `Image upload ${code}: ${e}`); }
      }
    }

    // Patient row
    await upsertPatient({
      patient_code:     code,
      full_name:        anyP.name ?? "",
      age_birth_raw:    anyP.ageBirthRaw ?? anyP.ageBirth ?? null,
      gender_raw:       anyP.genderRaw ?? anyP.gender ?? null,
      gender:           parseGender(anyP.genderRaw ?? anyP.gender ?? ""),
      phone_raw:        anyP.phoneRaw ?? anyP.phone ?? null,
      phone_normalized: normalizePhone(anyP.phoneRaw ?? anyP.phone ?? ""),
      address:          anyP.address || null,
      job:              anyP.job || null,
      notes:            anyP.notes || null,
      image_url:          imageUrl,
      image_minio_key:    imageMiniKey,
      image_url_vietmis:  null,
      created_date_raw:   null,
      last_exam_date_raw: null,
      first_synced_at:    new Date(),
      last_synced_at:     new Date(),
      raw_data:           profile,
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
          const lp  = path.join(CACHE_DIR, "files", code, local);
          const ext = f.fileType || "bin";
          const key = `patients/${code}/files/${randomUUID()}-${safeObjectKeyPart(f.title||`f${i+1}`)}.${ext}`;
          const url = await uploadFile(lp, key, contentTypeForExt(ext));
          await upsertFile({ ...base, minio_key: key, file_url: url, upload_status: "uploaded" });
          r.filesUploaded++;
        }
      } catch (e) {
        await upsertFile({ ...base, upload_status: "failed" });
      }
    }

    r.ok = true;
  } catch (err) {
    r.error = err instanceof Error ? err.message : String(err);
  }
  return r;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function run(): Promise<void> {
  console.log(`\n══ Migration Test: ${TOTAL} patients, batch size ${BATCH_SIZE} ══\n`);

  await ensureBucket();

  const context = await getBrowserContext();
  const page    = await getLoggedInPage(context);

  // Collect codes
  const codes = await collectBnCodes(page, TOTAL);
  check("Collected BN codes", codes.length > 0, `got ${codes.length}`);
  if (codes.length === 0) { await closeBrowser(); await closePool(); process.exit(1); }

  const actualTotal = Math.min(codes.length, TOTAL);
  const raw         = codes.slice(0, actualTotal);

  // Skip already-migrated patients (run-once safety)
  const existingRes = await query<{ patient_code: string }>(
    "SELECT patient_code FROM vietmis_patients WHERE patient_code = ANY($1::text[]) AND full_name IS NOT NULL",
    [raw],
  );
  const alreadyDone = new Set(existingRes.rows.map((r) => r.patient_code));
  if (alreadyDone.size > 0) {
    console.log(`[skip] ${alreadyDone.size} already migrated: ${[...alreadyDone].join(", ")}`);
  }
  const sliced = raw.filter((c) => !alreadyDone.has(c));
  if (sliced.length === 0) {
    console.log("[migration-test] All patients already migrated. Nothing to do.");
    await closeBrowser(); await closePool(); process.exit(0);
  }
  console.log(`Migrating ${sliced.length} new patients (skipped ${alreadyDone.size} existing)\n`);

  // Split into batches
  const batches: string[][] = [];
  for (let i = 0; i < sliced.length; i += BATCH_SIZE) batches.push(sliced.slice(i, i + BATCH_SIZE));
  console.log(`Running ${batches.length} batch(es) of up to ${BATCH_SIZE}\n`);

  const results: PatientResult[] = [];

  for (let bi = 0; bi < batches.length; bi++) {
    console.log(`── Batch ${bi + 1}/${batches.length} ────────────────────────────`);
    for (const code of batches[bi]) {
      const r = await migrateOne(page, context, code);
      results.push(r);
      console.log(`  ${r.ok ? "✓" : "✗"} ${r.code} | img=${r.imageUploaded} files=${r.filesUploaded}/${r.filesTotal}${r.error ? " ERR: " + r.error.slice(0, 80) : ""}`);
    }
  }

  await closeBrowser();

  // ── Post-migration assertions ────────────────────────────────────────────────
  console.log("\n── Post-migration assertions ──────────────────────");
  const pool = getPool();

  const dbCount = await pool.query<{ count: string }>(
    "SELECT COUNT(*) AS count FROM vietmis_patients WHERE patient_code = ANY($1::text[])",
    [sliced],
  );
  const dbRows = Number(dbCount.rows[0]?.count ?? 0);
  check(`DB has rows for all ${actualTotal} patients`, dbRows === actualTotal, `db_count=${dbRows}`);

  const withImages = results.filter((r) => r.hasImage);
  const imgInDb = await pool.query<{ count: string }>(
    "SELECT COUNT(*) AS count FROM vietmis_patients WHERE patient_code = ANY($1::text[]) AND image_url IS NOT NULL",
    [withImages.map((r) => r.code)],
  );
  const imgDbCount = Number(imgInDb.rows[0]?.count ?? 0);
  if (withImages.length > 0) {
    check(`Patients with images have image_url in DB`, imgDbCount === withImages.length,
      `expected=${withImages.length} db=${imgDbCount}`);
  } else {
    console.log("  [SKIP] No patients with images in this batch");
  }

  const withFiles = results.filter((r) => r.filesTotal > 0);
  if (withFiles.length > 0) {
    const fileRows = await pool.query<{ count: string }>(
      "SELECT COUNT(*) AS count FROM vietmis_patient_files WHERE patient_code = ANY($1::text[])",
      [withFiles.map((r) => r.code)],
    );
    const fileDbCount = Number(fileRows.rows[0]?.count ?? 0);
    check(`vietmis_patient_files has rows for patients with files`, fileDbCount > 0,
      `db_file_rows=${fileDbCount}`);
  } else {
    console.log("  [SKIP] No patients with attached files in this batch");
  }

  // ── Summary table ─────────────────────────────────────────────────────────────
  const ok      = results.filter((r) => r.ok).length;
  const failed  = results.filter((r) => !r.ok).length;
  const imgOk   = results.filter((r) => r.imageUploaded).length;
  const filesOk = results.reduce((s, r) => s + r.filesUploaded, 0);

  console.log(`\n${"═".repeat(50)}`);
  console.log(`Patients : ${ok} ok, ${failed} failed / ${actualTotal}`);
  console.log(`Images   : ${imgOk} uploaded to MinIO`);
  console.log(`Files    : ${filesOk} uploaded to MinIO`);
  console.log(`Checks   : ${failCount === 0 ? "ALL PASS" : failCount + " FAILED"}`);
  console.log("═".repeat(50));
  console.log("\nVerify in NocoDB → http://localhost:8010");
  console.log("  vietmis_patients  — check image_url columns are clickable");
  console.log("  vietmis_patient_files — check file_url columns");
  console.log("\nCache kept in: exports/migration-cache/ (no cleanup for test)\n");

  await closePool();
  if (failCount > 0 || failed > 0) process.exit(1);
}

run().catch(async (err) => {
  console.error("[migration-test] fatal:", err);
  await closeBrowser().catch(() => undefined);
  await closePool().catch(() => undefined);
  process.exit(1);
});
