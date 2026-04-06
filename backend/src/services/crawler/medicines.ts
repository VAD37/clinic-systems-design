/**
 * crawler/medicines.ts - Orchestrator: scrape medicines catalog -> upsert to DB.
 *
 * Two distinct modes:
 *
 *   syncMedicinesFromList(page)  - used by the daily scheduler
 *     1. Scrape all list rows (fast - no detail page requests).
 *     2. Query DB for existing medicine_ids.
 *     3. NEW medicines: fetch detail page to get input_price, how_to_use, etc.
 *     4. EXISTING medicines: upsert list-row data only (preserves detail fields).
 *
 *   migrateMedicineDetails(page)  - one-time CLI migration
 *     Fetches detail pages for ALL medicines regardless of DB state.
 *     Use after first deployment or to backfill detail fields for older records.
 */

import type { Page } from "playwright";
import { logger } from "../../shared/logger";
import { collectAllMedicineListRows } from "../vietmis-crawler/medicines";
import { scrapeMedicineDetail }       from "../vietmis-crawler/medicine-detail";
import {
  batchUpsertVietmisMedicines,
  batchUpsertMedicineListData,
  getExistingMedicineIds,
}                                     from "../../shared/db/medicines";
import type { CrawlerMedicineListRow, CrawlerMedicineDetail, VietmisMedicineInsert } from "../../shared/schema";

const SVC = "crawler/medicines";

// -- Helpers ------------------------------------------------------------------

function parsePrice(raw: string): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[^\d.]/g, "");
  const n = Number.parseFloat(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseQtyPerDay(raw: string): number | null {
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : null;
}

function buildFromListRow(row: CrawlerMedicineListRow): VietmisMedicineInsert {
  return {
    medicine_id:          row.medicineId,
    code:                 row.code          || null,
    med_name:             row.medName,
    unit:                 row.unit          || null,
    sell_price:           parsePrice(row.sellPrice),
    input_price:          null,
    stock:                row.stock         || null,
    packaging_note:       row.packagingNote || null,
    how_to_use:           null,
    default_qty_per_day:  null,
    category:             row.category      || null,
    category_id:          null,
    is_active:            row.isActive,
    zalo_medicine_name:   null,
    zalo_how_description: null,
    first_synced_at:      new Date(),
    last_synced_at:       new Date(),
  };
}

function mergeWithDetail(
  row: CrawlerMedicineListRow,
  detail: CrawlerMedicineDetail,
): VietmisMedicineInsert {
  return {
    medicine_id:          detail.medicineId,
    code:                 detail.code          || row.code          || null,
    med_name:             detail.medName       || row.medName,
    unit:                 detail.unit          || row.unit          || null,
    sell_price:           parsePrice(detail.sellPrice) ?? parsePrice(row.sellPrice),
    input_price:          parsePrice(detail.inputPrice),
    stock:                row.stock            || null,
    packaging_note:       detail.packagingNote || row.packagingNote || null,
    how_to_use:           detail.howToUse      || null,
    default_qty_per_day:  parseQtyPerDay(detail.defaultQtyPerDay),
    category:             detail.category      || row.category      || null,
    category_id:          detail.categoryId    || null,
    is_active:            row.isActive,
    zalo_medicine_name:   null,
    zalo_how_description: null,
    first_synced_at:      new Date(),
    last_synced_at:       new Date(),
  };
}

// -- Summary type -------------------------------------------------------------

export type MedicineCrawlSummary = {
  total:          number;
  newMedicines:   number;
  upserted:       number;
  detailFailed:   number;
  upsertFailed:   number;
  errors:         Array<{ medicineId: number; phase: "detail" | "upsert"; error: string }>;
};

// -- Daily sync ---------------------------------------------------------------

/**
 * Daily sync: fast list-page scrape for all medicines.
 * Only fetches detail page for medicines not yet in the DB.
 * Existing medicines get sell_price, stock, is_active, category updated from list.
 */
export async function syncMedicinesFromList(
  page: Page,
): Promise<MedicineCrawlSummary> {
  logger.info(SVC, "Starting daily medicine list sync");

  const listRows    = await collectAllMedicineListRows(page);
  const existingIds = await getExistingMedicineIds();

  const newRows   = listRows.filter((r) => !existingIds.has(r.medicineId));
  const knownRows = listRows.filter((r) =>  existingIds.has(r.medicineId));

  logger.info(SVC, `List: ${listRows.length} total - ${newRows.length} new, ${knownRows.length} known`);

  const detailInserts: VietmisMedicineInsert[] = [];
  const listInserts:   VietmisMedicineInsert[] = [];
  const errors: MedicineCrawlSummary["errors"] = [];
  let detailFailed = 0;

  // Fetch detail for new medicines only
  for (const row of newRows) {
    try {
      const detail = await scrapeMedicineDetail(page, row.medicineId);
      detailInserts.push(mergeWithDetail(row, detail));
      logger.info(SVC, `New medicine ${row.medicineId} "${row.medName}" - detail fetched`);
    } catch (err) {
      detailFailed++;
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(SVC, `Detail fetch failed for new medicine ${row.medicineId}: ${msg}`);
      errors.push({ medicineId: row.medicineId, phase: "detail", error: msg });
      listInserts.push(buildFromListRow(row));
    }
  }

  // Existing medicines: list-row update only
  for (const row of knownRows) {
    listInserts.push(buildFromListRow(row));
  }

  const r1 = await batchUpsertVietmisMedicines(detailInserts);
  const r2 = await batchUpsertMedicineListData(listInserts);

  for (const e of [...r1.errors, ...r2.errors]) {
    errors.push({ medicineId: e.medicineId, phase: "upsert", error: e.error });
  }

  const summary: MedicineCrawlSummary = {
    total:        listRows.length,
    newMedicines: newRows.length,
    upserted:     r1.upserted + r2.upserted,
    detailFailed,
    upsertFailed: r1.failed + r2.failed,
    errors,
  };

  logger.info(SVC, "Daily medicine sync complete", {
    total:        summary.total,
    newMedicines: summary.newMedicines,
    upserted:     summary.upserted,
    detailFailed: summary.detailFailed,
    upsertFailed: summary.upsertFailed,
  });

  return summary;
}

// -- One-time migration -------------------------------------------------------

/**
 * Full detail migration - fetches detail pages for ALL medicines.
 * Use once after initial deployment to populate input_price, how_to_use, etc.
 * Also use to backfill detail for medicines inserted via list-only sync.
 */
export async function migrateMedicineDetails(
  page: Page,
): Promise<MedicineCrawlSummary> {
  logger.info(SVC, "Starting full medicines detail migration");

  const listRows = await collectAllMedicineListRows(page);
  logger.info(SVC, `Collected ${listRows.length} medicine(s) - fetching detail for all`);

  const inserts: VietmisMedicineInsert[] = [];
  const errors: MedicineCrawlSummary["errors"] = [];
  let detailFailed = 0;

  for (const row of listRows) {
    try {
      const detail = await scrapeMedicineDetail(page, row.medicineId);
      inserts.push(mergeWithDetail(row, detail));
    } catch (err) {
      detailFailed++;
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(SVC, `Detail fetch failed for medicine ${row.medicineId}: ${msg}`);
      errors.push({ medicineId: row.medicineId, phase: "detail", error: msg });
      inserts.push(buildFromListRow(row));
    }
  }

  logger.info(SVC, `Upserting ${inserts.length} medicine(s) with full detail`);
  const result = await batchUpsertVietmisMedicines(inserts);

  for (const e of result.errors) {
    errors.push({ medicineId: e.medicineId, phase: "upsert", error: e.error });
  }

  const summary: MedicineCrawlSummary = {
    total:        listRows.length,
    newMedicines: listRows.length,
    upserted:     result.upserted,
    detailFailed,
    upsertFailed: result.failed,
    errors,
  };

  logger.info(SVC, "Medicine detail migration complete", {
    total:        summary.total,
    upserted:     summary.upserted,
    detailFailed: summary.detailFailed,
    upsertFailed: summary.upsertFailed,
  });

  return summary;
}