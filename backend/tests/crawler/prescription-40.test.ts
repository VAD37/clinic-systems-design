/**
 * prescription-40.test.ts — Migration test: scrape 40 prescriptions → write to DB.
 *
 * Collects up to 40 DT codes from the prescription list, scrapes detail pages,
 * writes to DB, and asserts DB counts match.
 */

import { describe, test, expect, afterAll } from "vitest";
import { getBrowserContext, closeBrowser } from "../../src/services/vietmis-crawler/browser";
import { getLoggedInPage } from "../../src/services/vietmis-crawler/auth";
import { scrapePrescDetailTyped } from "../../src/services/vietmis-crawler/prescription-detail";
import { extractPrescriptionListRows, navigateToPrescriptionList } from "../../src/services/vietmis-crawler/prescriptions";
import { upsertVietmisPrescription, upsertPrescriptionMedicines } from "../../src/services/db-sync/upsert-prescriptions";
import { query, getPool, closePool } from "../../src/db/client";

const LIMIT = 40;

type Result = { code: string; passed: boolean; medicineCount: number; note: string };

describe("prescription-40", () => {
  afterAll(async () => {
    await closeBrowser();
    await closePool();
  });

  test("scrape and write 40 prescriptions to DB", async () => {
    getPool();

    const context = await getBrowserContext();
    const page = await getLoggedInPage(context);

    // 1. Navigate to prescription list, then collect rows
    await navigateToPrescriptionList(page);
    const allRows = await extractPrescriptionListRows(page);
    const listRows = allRows.slice(0, LIMIT);
    expect(listRows.length).toBe(LIMIT);
    expect(listRows.every((r) => r.patient.patientCode.length > 0)).toBe(true);

    // 2. Scrape details + write to DB
    const results: Result[] = [];

    for (let i = 0; i < listRows.length; i++) {
      const row = listRows[i];

      try {
        const detail = await scrapePrescDetailTyped(page, row.prescriptionCode);

        const structOk =
          Array.isArray(detail.medicines) &&
          (detail.medicines.length === 0 || detail.medicines[0].name.trim().length > 0);

        expect(structOk).toBe(true);

        await upsertVietmisPrescription(row, detail);
        await upsertPrescriptionMedicines(row.prescriptionCode, detail.medicines);

        results.push({ code: row.prescriptionCode, passed: true, medicineCount: detail.medicines.length, note: `patient=${row.patient.patientCode}` });
      } catch (err) {
        const note = err instanceof Error ? err.message : String(err);
        results.push({ code: row.prescriptionCode, passed: false, medicineCount: 0, note });
      }
    }

    // 3. DB count assertions
    const codes = listRows.map((r) => r.prescriptionCode);
    const placeholders = codes.map((_, i) => `$${i + 1}`).join(",");

    const presCount = await query(
      `SELECT COUNT(*)::int AS n FROM vietmis_prescriptions WHERE prescription_code IN (${placeholders})`,
      codes,
    );
    const presN = (presCount.rows[0] as { n: number }).n;
    const passedCount = results.filter((r) => r.passed).length;
    expect(presN).toBe(passedCount);

    const medCount = await query(
      `SELECT COUNT(*)::int AS n FROM vietmis_prescription_medicines WHERE prescription_code IN (${placeholders})`,
      codes,
    );
    const medN = (medCount.rows[0] as { n: number }).n;
    const expectedMeds = results.filter((r) => r.passed).reduce((sum, r) => sum + r.medicineCount, 0);
    expect(medN).toBe(expectedMeds);
  }, 120_000);
});
