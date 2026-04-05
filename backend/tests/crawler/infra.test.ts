/**
 * infra.test.ts — DB + MinIO health checks (vitest migration).
 *
 * Verifies that Postgres and MinIO are reachable, writable, and readable.
 */

import { describe, test, expect, afterAll } from "vitest";
import fs from "fs/promises";
import path from "path";
import { getPool, closePool } from "../../src/db/client";
import {
  getMinioClient,
  ensureBucket,
  uploadBuffer,
  deleteObject,
} from "../../src/services/db-sync/minio";
import { config } from "../../src/shared/config";

const TEST_PATIENT_CODE = "TEST_INFRA_001";

function make1pxPng(): Buffer {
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

afterAll(async () => {
  const pool = getPool();
  await pool
    .query("DELETE FROM vietmis_patients WHERE patient_code = $1", [TEST_PATIENT_CODE])
    .catch(() => undefined);
  await closePool();
});

describe("infra health checks", () => {
  // ── DB Tests ──────────────────────────────────────────────────────────────

  test("DB: connect to Postgres", async () => {
    const pool = getPool();
    const r = await pool.query("SELECT 1 AS ok");
    expect(r.rows[0]?.ok).toBe(1);
  });

  test("DB: INSERT test patient", async () => {
    const pool = getPool();
    await pool.query(
      `INSERT INTO vietmis_patients
         (patient_code, full_name, first_synced_at, last_synced_at)
       VALUES ($1, $2, NOW(), NOW())
       ON CONFLICT (patient_code) DO UPDATE SET full_name = EXCLUDED.full_name, last_synced_at = NOW()`,
      [TEST_PATIENT_CODE, "INFRA TEST PATIENT"],
    );
  });

  test("DB: SELECT back matches", async () => {
    const pool = getPool();
    const r = await pool.query(
      "SELECT full_name FROM vietmis_patients WHERE patient_code = $1",
      [TEST_PATIENT_CODE],
    );
    expect(r.rows[0]?.full_name).toBe("INFRA TEST PATIENT");
  });

  test("DB: UPDATE advances last_synced_at", async () => {
    const pool = getPool();
    const before = await pool.query<{ last_synced_at: Date }>(
      "SELECT last_synced_at FROM vietmis_patients WHERE patient_code = $1",
      [TEST_PATIENT_CODE],
    );
    await new Promise((res) => setTimeout(res, 10));
    await pool.query(
      "UPDATE vietmis_patients SET full_name = $2, last_synced_at = NOW() WHERE patient_code = $1",
      [TEST_PATIENT_CODE, "INFRA TEST PATIENT (updated)"],
    );
    const after = await pool.query<{ last_synced_at: Date }>(
      "SELECT last_synced_at FROM vietmis_patients WHERE patient_code = $1",
      [TEST_PATIENT_CODE],
    );
    const beforeTs = before.rows[0]?.last_synced_at?.getTime() ?? 0;
    const afterTs = after.rows[0]?.last_synced_at?.getTime() ?? 0;
    expect(afterTs).toBeGreaterThanOrEqual(beforeTs);
  });

  test("DB: DELETE leaves 0 rows", async () => {
    const pool = getPool();
    await pool.query("DELETE FROM vietmis_patients WHERE patient_code = $1", [TEST_PATIENT_CODE]);
    const check = await pool.query(
      "SELECT COUNT(*) FROM vietmis_patients WHERE patient_code = $1",
      [TEST_PATIENT_CODE],
    );
    expect(Number(check.rows[0]?.count)).toBe(0);
  });

  // ── MinIO Tests ───────────────────────────────────────────────────────────

  test("MinIO: connect and listBuckets", async () => {
    const client = getMinioClient();
    const buckets = await client.listBuckets();
    expect(Array.isArray(buckets)).toBe(true);
  });

  test("MinIO: ensure bucket exists", async () => {
    await ensureBucket();
  });

  test("MinIO: upload 1px PNG buffer", async () => {
    const imageKey = "_test/infra-test-image.png";
    const imageBuffer = make1pxPng();
    const url = await uploadBuffer(imageBuffer, imageKey, "image/png");
    expect(url).toBeTruthy();
    await deleteObject(imageKey);
  });

  test("MinIO: upload text file", async () => {
    const textKey = "_test/infra-test-data.txt";
    const content = Buffer.from(`Clinic infra test\nTimestamp: ${new Date().toISOString()}\n`);
    const url = await uploadBuffer(content, textKey, "text/plain");
    expect(url).toBeTruthy();
    await deleteObject(textKey);
  });
});
