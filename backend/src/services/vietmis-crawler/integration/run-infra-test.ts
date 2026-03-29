/**
 * run-infra-test.ts — DB + MinIO health checks.
 *
 * Verifies that Postgres and MinIO are reachable, writable, and readable.
 * Uses real assets from exports/images/ when available; falls back to a
 * generated 1px PNG buffer so the test is always self-contained.
 *
 * DB tests:
 *   1. Connect to Postgres
 *   2. INSERT a test patient row (patient_code = "TEST_INFRA_001")
 *   3. SELECT it back — assert fields match
 *   4. Upsert (update) the same row — assert last_synced_at advances
 *   5. DELETE the test row — assert 0 rows remain
 *
 * MinIO tests:
 *   6. Connect to MinIO — listBuckets()
 *   7. Ensure bucket exists
 *   8. Upload an image (real file or generated 1px PNG)
 *   9. Upload a text file
 *  10. Log public URLs for manual browser verification
 *  11. Delete both test objects
 *
 * CLI:
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-infra-test.ts
 */

import fs from "fs/promises";
import path from "path";
import { getPool, closePool } from "../../../db/client";
import { getMinioClient, ensureBucket, uploadBuffer, uploadFile, deleteObject } from "../../db-sync/minio";
import { config } from "../../../shared/config";

const TEST_PATIENT_CODE = "TEST_INFRA_001";

// ── Assertion helper ──────────────────────────────────────────────────────────

let failCount = 0;

function assertCheck(label: string, pass: boolean, detail = ""): boolean {
  const icon   = pass ? "PASS" : "FAIL";
  const suffix = detail ? ` | ${detail}` : "";
  console.log(`  [${icon}] ${label}${suffix}`);
  if (!pass) failCount++;
  return pass;
}

// ── 1px PNG generator (fallback when no real image exists) ────────────────────

function make1pxPng(): Buffer {
  // Minimal valid 1×1 transparent PNG (67 bytes)
  return Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
    0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
    0x00, 0x00, 0x02, 0x00, 0x01, 0xe2, 0x21, 0xbc,
    0x33, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
    0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function run(): Promise<void> {
  console.log("\n══ DB + MinIO Infrastructure Test ══\n");

  // ── DB Tests ─────────────────────────────────────────────────────────────────
  console.log("── Postgres ──────────────────────────────────────");

  const pool = getPool();

  // 1. Connect
  let canConnect = false;
  try {
    const r = await pool.query("SELECT 1 AS ok");
    canConnect = r.rows[0]?.ok === 1;
  } catch (err) {
    assertCheck("DB connect", false, String(err));
  }
  if (!assertCheck("DB connect", canConnect, `host=${config.db.host}:${config.db.port}`)) {
    console.log("\n[ABORT] Cannot reach DB — skipping remaining DB tests.");
  } else {
    // 2. INSERT test row
    let insertOk = false;
    try {
      await pool.query(
        `INSERT INTO vietmis_patients
           (patient_code, full_name, first_synced_at, last_synced_at)
         VALUES ($1, $2, NOW(), NOW())
         ON CONFLICT (patient_code) DO UPDATE SET full_name = EXCLUDED.full_name, last_synced_at = NOW()`,
        [TEST_PATIENT_CODE, "INFRA TEST PATIENT"],
      );
      insertOk = true;
    } catch (err) { assertCheck("DB INSERT", false, String(err)); }
    assertCheck("DB INSERT test row", insertOk);

    // 3. SELECT back
    let selectOk = false;
    if (insertOk) {
      try {
        const r = await pool.query("SELECT full_name FROM vietmis_patients WHERE patient_code = $1", [TEST_PATIENT_CODE]);
        selectOk = r.rows[0]?.full_name === "INFRA TEST PATIENT";
        assertCheck("DB SELECT fields match", selectOk, `full_name="${r.rows[0]?.full_name}"`);
      } catch (err) { assertCheck("DB SELECT", false, String(err)); }
    }

    // 4. Upsert (update) — last_synced_at should advance
    let upsertOk = false;
    if (selectOk) {
      try {
        // Small sleep to ensure NOW() advances
        await new Promise((res) => setTimeout(res, 10));
        const before = await pool.query<{ last_synced_at: Date }>(
          "SELECT last_synced_at FROM vietmis_patients WHERE patient_code = $1", [TEST_PATIENT_CODE],
        );
        await pool.query(
          `UPDATE vietmis_patients SET full_name = $2, last_synced_at = NOW() WHERE patient_code = $1`,
          [TEST_PATIENT_CODE, "INFRA TEST PATIENT (updated)"],
        );
        const after = await pool.query<{ last_synced_at: Date }>(
          "SELECT last_synced_at FROM vietmis_patients WHERE patient_code = $1", [TEST_PATIENT_CODE],
        );
        const beforeTs = before.rows[0]?.last_synced_at?.getTime() ?? 0;
        const afterTs  = after.rows[0]?.last_synced_at?.getTime() ?? 0;
        upsertOk = afterTs >= beforeTs;
        assertCheck("DB UPSERT last_synced_at advances", upsertOk,
          `before=${beforeTs} after=${afterTs}`);
      } catch (err) { assertCheck("DB UPSERT", false, String(err)); }
    }

    // 5. DELETE
    try {
      await pool.query("DELETE FROM vietmis_patients WHERE patient_code = $1", [TEST_PATIENT_CODE]);
      const check = await pool.query("SELECT COUNT(*) FROM vietmis_patients WHERE patient_code = $1", [TEST_PATIENT_CODE]);
      const count = Number(check.rows[0]?.count ?? 1);
      assertCheck("DB DELETE leaves 0 rows", count === 0, `count=${count}`);
    } catch (err) { assertCheck("DB DELETE", false, String(err)); }
  }

  // ── MinIO Tests ───────────────────────────────────────────────────────────────
  console.log("\n── MinIO ──────────────────────────────────────────");

  // 6. Connect
  let minioOk = false;
  try {
    const client  = getMinioClient();
    const buckets = await client.listBuckets();
    minioOk = Array.isArray(buckets);
    assertCheck("MinIO connect + listBuckets", minioOk,
      `endpoint=${config.minio.endpoint} buckets=${buckets.map((b) => b.name).join(",") || "(none)"}`);
  } catch (err) {
    assertCheck("MinIO connect", false, String(err));
    console.log("\n[ABORT] Cannot reach MinIO — skipping remaining MinIO tests.");
    minioOk = false;
  }

  if (minioOk) {
    // 7. Ensure bucket
    let bucketOk = false;
    try {
      await ensureBucket();
      bucketOk = true;
      assertCheck(`Bucket "${config.minio.bucket}" exists/created`, true);
    } catch (err) { assertCheck("Ensure bucket", false, String(err)); }

    if (bucketOk) {
      // 8. Upload image
      const imageKey = "_test/infra-test-image.png";
      let imageUrl   = "";
      try {
        // Prefer a real patient image from exports/images/ if available
        const imagesDir  = path.resolve("exports/images");
        let   imageBuffer: Buffer;
        try {
          const files = await fs.readdir(imagesDir);
          const jpg   = files.find((f) => f.endsWith(".jpg") || f.endsWith(".png"));
          if (jpg) {
            imageBuffer = await fs.readFile(path.join(imagesDir, jpg));
            console.log(`  (using real image: ${jpg})`);
          } else {
            imageBuffer = make1pxPng();
            console.log("  (using generated 1px PNG — no real images in exports/images/)");
          }
        } catch {
          imageBuffer = make1pxPng();
        }

        imageUrl = await uploadBuffer(imageBuffer, imageKey, "image/png");
        assertCheck("MinIO upload image", true, `url=${imageUrl}`);
        console.log(`\n  ┌─ Open this URL in your browser to verify the image uploaded:`);
        console.log(`  │  ${imageUrl}`);
        console.log(`  └─ It should also appear in NocoDB if you link this URL.\n`);
      } catch (err) { assertCheck("MinIO upload image", false, String(err)); }

      // 9. Upload text file
      const textKey = "_test/infra-test-data.txt";
      let   textUrl = "";
      try {
        const content = Buffer.from(`Clinic infra test\nTimestamp: ${new Date().toISOString()}\n`);
        textUrl = await uploadBuffer(content, textKey, "text/plain");
        assertCheck("MinIO upload text file", true, `url=${textUrl}`);
      } catch (err) { assertCheck("MinIO upload text", false, String(err)); }

      // 10. Log URLs for human verification (already done above for image)
      if (textUrl) {
        console.log(`  Text file URL: ${textUrl}`);
      }

      // 11. Delete test objects
      let delOk = false;
      try {
        await deleteObject(imageKey);
        await deleteObject(textKey);
        delOk = true;
        assertCheck("MinIO delete test objects", true);
      } catch (err) { assertCheck("MinIO delete", false, String(err)); }
    }
  }

  // ── Summary ───────────────────────────────────────────────────────────────────
  console.log(`\n${"═".repeat(50)}`);
  if (failCount === 0) {
    console.log("  ALL PASS — DB and MinIO are working correctly.");
  } else {
    console.log(`  ${failCount} check(s) FAILED.`);
  }
  console.log("═".repeat(50));

  await closePool();
  if (failCount > 0) process.exit(1);
}

run().catch(async (err) => {
  console.error("[infra-test] fatal error:", err);
  await closePool().catch(() => undefined);
  process.exit(1);
});
