/**
 * maintenance-live.test.ts — Live integration test for runDailyMaintenance().
 *
 * Corrupts known-good data in the live DB, runs maintenance, asserts repair.
 * Maintenance re-imports from vietmis.vn, restoring the row to canonical state.
 */

import { describe, test, expect, afterAll } from "vitest";
import { query } from "../../src/db/client";
import { getBrowserContext, closeBrowser } from "../../src/services/vietmis-crawler/browser";
import { getLoggedInPage } from "../../src/services/vietmis-crawler/auth";
import { runDailyMaintenance } from "../../src/services/scheduler/daily-maintenance";
import { syncOnePatient } from "../../src/services/crawler/single";
import { scrapePrescDetail, scrapePrescDetailTyped } from "../../src/services/vietmis-crawler/prescription-detail";
import { upsertVietmisPrescription, upsertPrescriptionMedicines } from "../../src/services/db-sync/upsert-prescriptions";
import { parseViDateToUnix } from "../../src/services/vietmis-crawler/parse-utils";
import type { CrawlerPrescriptionListRow } from "../../src/shared/schema";
import type { PrescDetail } from "../../src/services/vietmis-crawler/prescription-detail";

const PATIENT_CODE = "BN260225002";
const PRESC_CODE = "DT260225004";

/** Build a CrawlerPrescriptionListRow from the detail page header + known patient code. */
function buildListRowFromDetail(
  raw: PrescDetail,
  prescriptionCode: string,
  patientCode: string,
): CrawlerPrescriptionListRow {
  const h = raw.header;
  const get = (...keys: string[]): string => {
    for (const k of keys) {
      const found = Object.keys(h).find((hk) => hk.toLowerCase().includes(k.toLowerCase()));
      if (found) return h[found] ?? "";
    }
    return "";
  };
  const createdDateRaw = get("ngày tạo", "ngày lập", "created");
  return {
    rowId: "",
    prescriptionCode,
    patient: { patientCode, name: get("bệnh nhân", "họ tên", "tên"), genderRaw: "", ageRaw: "" },
    diagnosis: get("chẩn đoán", "chan doan", "diagnosis"),
    revisitDateRaw: get("tái khám", "ngày tái", "revisit"),
    doctorName: get("bác sĩ", "người lập", "bs", "doctor"),
    createdDateRaw,
    createdAtUnix: parseViDateToUnix(createdDateRaw),
  };
}

describe("maintenance-live", () => {
  afterAll(async () => {
    await closeBrowser();
  });

  test.skip("corrupt data and repair via maintenance", async () => {
    const ctx = await getBrowserContext();
    const page = await getLoggedInPage(ctx);

    // 0. Ensure patient + prescription exist (crawl from vietmis if absent)
    const existing = await query(
      "SELECT 1 FROM clients WHERE patient_code = $1",
      [PATIENT_CODE],
    );
    if (existing.rows.length === 0) {
      await syncOnePatient(page, ctx, PATIENT_CODE);
    }

    const prescExists = await query(
      "SELECT 1 FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE],
    );
    if (prescExists.rows.length === 0) {
      const raw = await scrapePrescDetail(page, PRESC_CODE);
      const detail = await scrapePrescDetailTyped(page, PRESC_CODE);
      const listRow = buildListRowFromDetail(raw, PRESC_CODE, PATIENT_CODE);
      await upsertVietmisPrescription(listRow, detail);
      await upsertPrescriptionMedicines(PRESC_CODE, detail.medicines);
    }

    // 1. Record current good state
    const clientBefore = await query<{
      last_diagnosis: string | null;
      last_examination_date: string | null;
    }>(
      "SELECT last_diagnosis, last_examination_date FROM clients WHERE patient_code = $1",
      [PATIENT_CODE],
    );
    expect(clientBefore.rows.length).toBeGreaterThan(0);

    const prescBefore = await query<{ diagnosis: string | null }>(
      "SELECT diagnosis FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE],
    );
    expect(prescBefore.rows.length).toBeGreaterThan(0);

    // 2. Corrupt the data
    await query(
      `UPDATE clients
       SET last_diagnosis = NULL, last_examination_date = NULL
       WHERE patient_code = $1`,
      [PATIENT_CODE],
    );

    await query(
      "UPDATE vietmis_prescriptions SET diagnosis = NULL WHERE prescription_code = $1",
      [PRESC_CODE],
    );

    // 3. Run maintenance
    const result = await runDailyMaintenance(page, ctx);
    expect(result).toBeDefined();

    // 4. Assert repair
    const clientAfter = await query<{
      last_diagnosis: string | null;
      last_examination_date: string | null;
    }>(
      "SELECT last_diagnosis, last_examination_date FROM clients WHERE patient_code = $1",
      [PATIENT_CODE],
    );

    expect(clientAfter.rows[0]!.last_diagnosis).not.toBeNull();
    expect(clientAfter.rows[0]!.last_examination_date).not.toBeNull();

    const prescAfter = await query<{ diagnosis: string | null }>(
      "SELECT diagnosis FROM vietmis_prescriptions WHERE prescription_code = $1",
      [PRESC_CODE],
    );

    expect(prescAfter.rows[0]!.diagnosis).not.toBeNull();
  }, 180_000);
});
