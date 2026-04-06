/**
 * shared/db/medicines.ts — DB helpers for the vietmis_medicines table.
 *
 * Upsert strategy:
 *   ON CONFLICT (medicine_id) DO UPDATE — overwrites all crawler-sourced columns.
 *   NEVER overwrites: zalo_medicine_name, zalo_how_description, first_synced_at.
 *   These are manually set by nurses and must survive daily re-crawls.
 *
 * Called by: services/crawler/medicines.ts
 * Never import from services/ — this is a shared library.
 */

import { query } from "../../db/client";
import type { VietmisMedicineInsert } from "../schema";

// ── Upsert single medicine ─────────────────────────────────────────────────────

export async function upsertVietmisMedicine(
  row: VietmisMedicineInsert,
): Promise<void> {
  await query(
    `INSERT INTO vietmis_medicines (
       medicine_id, code, med_name, unit, sell_price, input_price,
       stock, packaging_note, how_to_use, default_qty_per_day,
       category, category_id, is_active,
       first_synced_at, last_synced_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10,
       $11, $12, $13,
       now(), now()
     )
     ON CONFLICT (medicine_id) DO UPDATE SET
       code                = EXCLUDED.code,
       med_name            = EXCLUDED.med_name,
       unit                = EXCLUDED.unit,
       sell_price          = EXCLUDED.sell_price,
       input_price         = EXCLUDED.input_price,
       stock               = EXCLUDED.stock,
       packaging_note      = EXCLUDED.packaging_note,
       how_to_use          = EXCLUDED.how_to_use,
       default_qty_per_day = EXCLUDED.default_qty_per_day,
       category            = EXCLUDED.category,
       category_id         = EXCLUDED.category_id,
       is_active           = EXCLUDED.is_active,
       last_synced_at      = now()
     -- zalo_medicine_name, zalo_how_description, first_synced_at intentionally excluded`,
    [
      row.medicine_id,
      row.code       || null,
      row.med_name,
      row.unit       || null,
      row.sell_price  ?? null,
      row.input_price ?? null,
      row.stock            || null,
      row.packaging_note   || null,
      row.how_to_use       || null,
      row.default_qty_per_day ?? null,
      row.category    || null,
      row.category_id || null,
      row.is_active,
    ],
  );
}

// ── Batch upsert ───────────────────────────────────────────────────────────────

/**
 * Upsert an array of medicines sequentially.
 * Returns the count of rows processed (success + failure counted separately).
 */
export async function batchUpsertVietmisMedicines(
  rows: VietmisMedicineInsert[],
): Promise<{ upserted: number; failed: number; errors: Array<{ medicineId: number; error: string }> }> {
  let upserted = 0;
  let failed   = 0;
  const errors: Array<{ medicineId: number; error: string }> = [];

  for (const row of rows) {
    try {
      await upsertVietmisMedicine(row);
      upserted++;
    } catch (err) {
      failed++;
      errors.push({
        medicineId: row.medicine_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { upserted, failed, errors };
}

// ── List-only upsert ─────────────────────────────────────────────────────────

/**
 * Upsert list-page fields only. Used by the daily sync for medicines already in DB.
 * ON CONFLICT preserves detail-only columns (input_price, how_to_use,
 * default_qty_per_day, category_id) that are expensive to re-fetch every day.
 */
export async function upsertMedicineListData(
  row: VietmisMedicineInsert,
): Promise<void> {
  await query(
    `INSERT INTO vietmis_medicines (
       medicine_id, code, med_name, unit, sell_price,
       stock, packaging_note, category, is_active,
       first_synced_at, last_synced_at
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9,
       now(), now()
     )
     ON CONFLICT (medicine_id) DO UPDATE SET
       code           = EXCLUDED.code,
       med_name       = EXCLUDED.med_name,
       unit           = EXCLUDED.unit,
       sell_price     = EXCLUDED.sell_price,
       stock          = EXCLUDED.stock,
       packaging_note = EXCLUDED.packaging_note,
       category       = EXCLUDED.category,
       is_active      = EXCLUDED.is_active,
       last_synced_at = now()
     -- input_price, how_to_use, default_qty_per_day, category_id intentionally preserved`,
    [
      row.medicine_id,
      row.code       || null,
      row.med_name,
      row.unit       || null,
      row.sell_price  ?? null,
      row.stock            || null,
      row.packaging_note   || null,
      row.category    || null,
      row.is_active,
    ],
  );
}

export async function batchUpsertMedicineListData(
  rows: VietmisMedicineInsert[],
): Promise<{ upserted: number; failed: number; errors: Array<{ medicineId: number; error: string }> }> {
  let upserted = 0;
  let failed   = 0;
  const errors: Array<{ medicineId: number; error: string }> = [];

  for (const row of rows) {
    try {
      await upsertMedicineListData(row);
      upserted++;
    } catch (err) {
      failed++;
      errors.push({
        medicineId: row.medicine_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { upserted, failed, errors };
}

// ── Existence check ────────────────────────────────────────────────────────────

/** Return the set of medicine_ids already in the DB. Used to detect new medicines. */
export async function getExistingMedicineIds(): Promise<Set<number>> {
  const res = await query<{ medicine_id: number }>(
    "SELECT medicine_id FROM vietmis_medicines",
  );
  return new Set(res.rows.map((r) => Number(r.medicine_id)));
}

// ── Query helpers ──────────────────────────────────────────────────────────────

export async function getMedicineById(
  medicineId: number,
): Promise<{ medicine_id: number; med_name: string; zalo_medicine_name: string | null; zalo_how_description: string | null } | null> {
  const res = await query<{
    medicine_id: number;
    med_name: string;
    zalo_medicine_name: string | null;
    zalo_how_description: string | null;
  }>(
    `SELECT medicine_id, med_name, zalo_medicine_name, zalo_how_description
       FROM vietmis_medicines WHERE medicine_id = $1`,
    [medicineId],
  );
  return res.rows[0] ?? null;
}
