/**
 * prescription.test.ts — Integration test for prescription-detail scraper + DB write.
 *
 * Phase 1: Scrape assertions on each prescription in expected values.
 * Phase 2: DB write test for DT260225004.
 * Phase 3: Medicine replacement (expand/shrink/collapse).
 */

import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { getBrowserContext, closeBrowser } from "../../src/services/vietmis-crawler/browser";
import { getLoggedInPage } from "../../src/services/vietmis-crawler/auth";
import { scrapePrescDetail, scrapePrescDetailTyped } from "../../src/services/vietmis-crawler/prescription-detail";
import { upsertVietmisPrescription, upsertPrescriptionMedicines } from "../../src/services/db-sync/upsert-prescriptions";
import { query, closePool } from "../../src/db/client";
import { parseViDateToUnix } from "../../src/services/vietmis-crawler/parse-utils";
import { EXPECTED } from "./fixtures/prescription-detail.expected";
import type { CrawlerPrescriptionListRow } from "../../src/shared/schema";
import type { Page, BrowserContext } from "playwright";
import type { PrescDetail } from "../../src/services/vietmis-crawler/prescription-detail";

const DB_TEST_CODE = "DT260225004";
const DB_TEST_PATIENT = "BN260225002";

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

let page: Page;
let context: BrowserContext;

describe("prescription scraper", () => {
  beforeAll(async () => {
    context = await getBrowserContext();
    page = await getLoggedInPage(context);
  }, 30_000);

  afterAll(async () => {
    await closeBrowser();
    await closePool();
  });

  // ── Phase 1: Scrape assertions ──────────────────────────────────────────────

  for (const id of Object.keys(EXPECTED)) {
    const exp = EXPECTED[id];

    test(`scrapes ${id} correctly`, async () => {
      const detail = await scrapePrescDetail(page, id);

      const h = detail.header;
      const get = (...keys: string[]) => {
        for (const k of keys) {
          const found = Object.keys(h).find((hk) => hk.toLowerCase().includes(k.toLowerCase()));
          if (found) return h[found];
        }
        return "";
      };

      expect(get("họ tên", "bệnh nhân", "tên")).toBe(exp.patientName);
      expect(get("điện thoại", "phone", "sđt") || h["Phone"]).toBe(exp.phone);
      expect(get("chẩn đoán", "chan doan")).toBe(exp.diagnosis);
      if (exp.revisitDate !== undefined) {
        expect(get("tái khám", "ngày tái")).toBe(exp.revisitDate);
      }
      if (exp.doctor !== undefined) {
        expect(get("bác sĩ", "người lập")).toBe(exp.doctor);
      }
      expect(detail.medicineRows.length).toBe(exp.medicineCount);

      const med0 = detail.medicineRows[0];
      expect(med0?.[1] ?? "").toBe(exp.firstMedicineName);
      expect(med0?.[2] ?? "").toBe(exp.firstMedicineQty);
      expect(med0?.[3] ?? "").toBe(exp.firstMedicineUnit);
      expect(med0?.[4] ?? "").toBe(exp.firstMedicineUsage);
    }, 60_000);
  }

  // ── Phase 2: DB write test ────────────────────────────────────────────────

  test(`DB write test: ${DB_TEST_CODE}`, async () => {
    // Build listRow from detail page header (DT260225004 is too old for page 1 of the live list)
    const raw = await scrapePrescDetail(page, DB_TEST_CODE);
    const detail = await scrapePrescDetailTyped(page, DB_TEST_CODE);
    const listRow = buildListRowFromDetail(raw, DB_TEST_CODE, DB_TEST_PATIENT);
    expect(detail.medicines.length).toBe(1);
    expect(detail.diagnosis.length).toBeGreaterThan(0);

    // Pre-test cleanup
    await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code = $1", [DB_TEST_CODE]);
    await query("DELETE FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
    const preClean = await query("SELECT 1 FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
    expect(preClean.rows.length).toBe(0);

    // Upsert
    await upsertVietmisPrescription(listRow, detail);
    await upsertPrescriptionMedicines(DB_TEST_CODE, detail.medicines);

    // Verify prescription row
    const presRow = await query(
      "SELECT prescription_code, patient_code, diagnosis, created_date_raw FROM vietmis_prescriptions WHERE prescription_code = $1",
      [DB_TEST_CODE],
    );
    expect(presRow.rows.length).toBe(1);
    const r = presRow.rows[0] as Record<string, string>;
    expect(r.patient_code).toBe("BN260225002");
    expect((r.diagnosis ?? "").length).toBeGreaterThan(0);
    expect((r.created_date_raw ?? "").length).toBeGreaterThan(0);

    // Verify medicine rows
    const medRows = await query(
      "SELECT sort_order, name, quantity, unit FROM vietmis_prescription_medicines WHERE prescription_code = $1 ORDER BY sort_order",
      [DB_TEST_CODE],
    );
    expect(medRows.rows.length).toBe(1);
    const m = medRows.rows[0] as Record<string, unknown>;
    expect(String(m.name ?? "").length).toBeGreaterThan(0);
    expect(m.sort_order).toBe(0);

    // Cleanup
    await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code = $1", [DB_TEST_CODE]);
    await query("DELETE FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
    const postClean = await query("SELECT 1 FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
    expect(postClean.rows.length).toBe(0);
  }, 120_000);

  // ── Phase 3: Medicine replacement test ──────────────────────────────────────

  test("medicine replacement: expand/shrink/collapse", async () => {
    // Build listRow from detail page header (same approach as Phase 2)
    const raw = await scrapePrescDetail(page, DB_TEST_CODE);
    const detail = await scrapePrescDetailTyped(page, DB_TEST_CODE);
    const listRow = buildListRowFromDetail(raw, DB_TEST_CODE, DB_TEST_PATIENT);

    await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code = $1", [DB_TEST_CODE]);
    await query("DELETE FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
    await upsertVietmisPrescription(listRow, detail);
    await upsertPrescriptionMedicines(DB_TEST_CODE, detail.medicines);

    const baselineCount = await query(
      "SELECT COUNT(*)::int AS n FROM vietmis_prescription_medicines WHERE prescription_code = $1",
      [DB_TEST_CODE],
    );
    const baseline = (baselineCount.rows[0] as { n: number }).n;
    expect(baseline).toBe(detail.medicines.length);

    // Case 1: Expand — replace with 3 fake medicines
    const fakeMedicines3 = [
      { medicineIdRaw: "T001", medicineId: 1, name: "Thuốc A", quantity: 10, unit: "viên", usage: "2 viên/ngày" },
      { medicineIdRaw: "T002", medicineId: 2, name: "Thuốc B", quantity: 5,  unit: "gói",  usage: "1 gói sáng" },
      { medicineIdRaw: "T003", medicineId: 3, name: "Thuốc C", quantity: 1,  unit: "lọ",   usage: "uống tối" },
    ];
    await upsertPrescriptionMedicines(DB_TEST_CODE, fakeMedicines3);
    const expand = await query(
      "SELECT sort_order, name FROM vietmis_prescription_medicines WHERE prescription_code = $1 ORDER BY sort_order",
      [DB_TEST_CODE],
    );
    expect(expand.rows.length).toBe(3);
    expect((expand.rows as { sort_order: number }[]).map((r) => r.sort_order).join(",")).toBe("0,1,2");

    // Case 2: Shrink — replace with 1 fake medicine
    const fakeMedicines1 = [
      { medicineIdRaw: "T099", medicineId: 99, name: "Thuốc duy nhất", quantity: 7, unit: "viên", usage: "3 lần/ngày" },
    ];
    await upsertPrescriptionMedicines(DB_TEST_CODE, fakeMedicines1);
    const shrink = await query(
      "SELECT sort_order, name FROM vietmis_prescription_medicines WHERE prescription_code = $1 ORDER BY sort_order",
      [DB_TEST_CODE],
    );
    expect(shrink.rows.length).toBe(1);
    expect((shrink.rows as { sort_order: number }[]).some((r) => r.sort_order > 0)).toBe(false);

    // Case 3: Collapse — replace with empty list
    await upsertPrescriptionMedicines(DB_TEST_CODE, []);
    const collapse = await query(
      "SELECT 1 FROM vietmis_prescription_medicines WHERE prescription_code = $1",
      [DB_TEST_CODE],
    );
    expect(collapse.rows.length).toBe(0);

    // Case 4: Restore — put original scraped list back
    await upsertPrescriptionMedicines(DB_TEST_CODE, detail.medicines);
    const restore = await query(
      "SELECT sort_order, name FROM vietmis_prescription_medicines WHERE prescription_code = $1 ORDER BY sort_order",
      [DB_TEST_CODE],
    );
    expect(restore.rows.length).toBe(detail.medicines.length);

    // Cleanup
    await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code = $1", [DB_TEST_CODE]);
    await query("DELETE FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
    const clean = await query("SELECT 1 FROM vietmis_prescriptions WHERE prescription_code = $1", [DB_TEST_CODE]);
    expect(clean.rows.length).toBe(0);
  }, 120_000);
});
