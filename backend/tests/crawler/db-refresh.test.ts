/**
 * db-refresh.test.ts — DB test for created_date_raw / last_exam_date_raw COALESCE on upsert.
 *
 * Uses BN990101099 as the scratch-space patient (seed-space code, never a real vietmis patient).
 */

import { describe, test, expect, afterAll } from "vitest";
import { query, getPool, closePool } from "../../src/db/client";

const TEST_CODE = "BN990101099";

async function getRow(): Promise<Record<string, unknown> | null> {
  const res = await query(
    "SELECT patient_code, created_date_raw, last_exam_date_raw FROM vietmis_patients WHERE patient_code = $1",
    [TEST_CODE],
  );
  return (res.rows[0] as Record<string, unknown>) ?? null;
}

async function upsertRow(
  createdDateRaw: string | null,
  lastExamDateRaw: string | null,
): Promise<void> {
  await query(
    `INSERT INTO vietmis_patients
       (patient_code, full_name, created_date_raw, last_exam_date_raw, first_synced_at, last_synced_at)
     VALUES ($1, $2, $3, $4, NOW(), NOW())
     ON CONFLICT (patient_code) DO UPDATE SET
       created_date_raw    = COALESCE(EXCLUDED.created_date_raw,    vietmis_patients.created_date_raw),
       last_exam_date_raw  = COALESCE(EXCLUDED.last_exam_date_raw,  vietmis_patients.last_exam_date_raw),
       last_synced_at      = NOW()`,
    [TEST_CODE, "Test tên ()!@", createdDateRaw, lastExamDateRaw],
  );
}

async function deleteRow(): Promise<void> {
  await query("DELETE FROM vietmis_patients WHERE patient_code = $1", [TEST_CODE]);
}

afterAll(async () => {
  await deleteRow().catch(() => undefined);
  await closePool();
});

describe("db-refresh COALESCE upsert", () => {
  test("pre-test cleanup", async () => {
    getPool();
    await deleteRow();
    const row = await getRow();
    expect(row).toBeNull();
  });

  test("initial insert — both dates = 25/02/2026", async () => {
    await upsertRow("25/02/2026", "25/02/2026");
    const row = await getRow();
    expect(row).not.toBeNull();
    expect(row?.created_date_raw).toBe("25/02/2026");
    expect(row?.last_exam_date_raw).toBe("25/02/2026");
  });

  test("update last_exam_date_raw to 01/03/2026, created unchanged", async () => {
    await upsertRow("25/02/2026", "01/03/2026");
    const row = await getRow();
    expect(row?.last_exam_date_raw).toBe("01/03/2026");
    expect(row?.created_date_raw).toBe("25/02/2026");
  });

  test("upsert null for both — COALESCE keeps existing values", async () => {
    await upsertRow(null, null);
    const row = await getRow();
    expect(row?.last_exam_date_raw).toBe("01/03/2026");
    expect(row?.created_date_raw).toBe("25/02/2026");
  });

  test("update created_date_raw to 24/02/2026, last_exam stays via COALESCE", async () => {
    await upsertRow("24/02/2026", null);
    const row = await getRow();
    expect(row?.created_date_raw).toBe("24/02/2026");
    expect(row?.last_exam_date_raw).toBe("01/03/2026");
  });
});
