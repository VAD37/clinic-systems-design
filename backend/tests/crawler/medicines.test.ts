/**
 * medicines.test.ts — Integration test for medicines catalog crawler + DB write.
 *
 * Phase 1: Live list scrape — confirm at least one medicine is returned.
 * Phase 2: Live detail scrape of medicine 38 — assert against expected fixture.
 * Phase 3: DB upsert of medicine 38 — then manually set zalo fields — re-upsert — confirm zalo fields preserved.
 *
 * Requires: VPN + .env with VIETMIS credentials + running DB (clinic_test).
 * Run: npx vitest run tests/crawler/medicines.test.ts
 */

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { getBrowserContext, closeBrowser } from "../../src/services/vietmis-crawler/browser";
import { getLoggedInPage } from "../../src/services/vietmis-crawler/auth";
import { collectAllMedicineListRows } from "../../src/services/vietmis-crawler/medicines";
import { scrapeMedicineDetail } from "../../src/services/vietmis-crawler/medicine-detail";
import { upsertVietmisMedicine, getMedicineById } from "../../src/shared/db/medicines";
import { query, closePool } from "../../src/db/client";
import { EXPECTED } from "./fixtures/medicine-detail.expected";
import type { Page, BrowserContext } from "playwright";
import type { VietmisMedicineInsert } from "../../src/shared/schema";

const TEST_MEDICINE_ID = 38;

let page: Page;
let context: BrowserContext;

describe("medicines crawler", () => {
  beforeAll(async () => {
    context = await getBrowserContext();
    page = await getLoggedInPage(context);
  }, 30_000);

  afterAll(async () => {
    await closeBrowser();
    await closePool();
  });

  // ── Phase 1: List page ──────────────────────────────────────────────────────

  test("collectAllMedicineListRows returns at least one row", async () => {
    const rows = await collectAllMedicineListRows(page);
    expect(rows.length).toBeGreaterThan(0);
    // Spot-check shape of first row
    const first = rows[0];
    expect(typeof first.medicineId).toBe("number");
    expect(typeof first.medName).toBe("string");
    expect(first.medName.length).toBeGreaterThan(0);
  }, 60_000);

  // ── Phase 2: Detail page ────────────────────────────────────────────────────

  test(`scrapeMedicineDetail(38) matches fixture`, async () => {
    const detail = await scrapeMedicineDetail(page, TEST_MEDICINE_ID);
    const expected = EXPECTED[TEST_MEDICINE_ID];

    expect(detail.medicineId).toBe(expected.medicineId);
    expect(detail.medName).toBe(expected.medName);
    expect(detail.unit).toBe(expected.unit);
    expect(detail.sellPrice).toBe(expected.sellPrice);
    expect(detail.inputPrice).toBe(expected.inputPrice);
    expect(detail.howToUse).toBe(expected.howToUse);
    expect(detail.category).toBe(expected.category);
    expect(detail.categoryId).toBe(expected.categoryId);
  }, 30_000);

  // ── Phase 3: Upsert + Zalo field preservation ───────────────────────────────

  test("upsertVietmisMedicine preserves zalo_medicine_name on re-upsert", async () => {
    const insert: VietmisMedicineInsert = {
      medicine_id:         TEST_MEDICINE_ID,
      code:                "",
      med_name:            "Ultracet",
      unit:                "Viên",
      sell_price:          9500,
      input_price:         9500,
      stock:               null,
      packaging_note:      null,
      how_to_use:          "Sáng: 1 viên - Chiều 1 viên",
      default_qty_per_day: 0,
      category:            "KHÁNG VIÊM",
      category_id:         "12",
      is_active:           true,
      zalo_medicine_name:   null,
      zalo_how_description: null,
      first_synced_at:      new Date(),
      last_synced_at:       new Date(),
    };

    // Initial upsert
    await upsertVietmisMedicine(insert);

    // Manually set zalo_medicine_name (simulating nurse override in NocoDB)
    await query(
      `UPDATE vietmis_medicines SET zalo_medicine_name = $1 WHERE medicine_id = $2`,
      ["Thuốc kháng viêm", TEST_MEDICINE_ID],
    );

    // Re-upsert (simulates next daily crawl)
    const reInsert: VietmisMedicineInsert = {
      ...insert,
      last_synced_at: new Date(),
    };
    await upsertVietmisMedicine(reInsert);

    // Verify zalo field was NOT overwritten
    const row = await getMedicineById(TEST_MEDICINE_ID);
    expect(row).not.toBeNull();
    expect(row?.zalo_medicine_name).toBe("Thuốc kháng viêm");

    // Cleanup
    await query(`DELETE FROM vietmis_medicines WHERE medicine_id = $1`, [TEST_MEDICINE_ID]);
  }, 30_000);
});
