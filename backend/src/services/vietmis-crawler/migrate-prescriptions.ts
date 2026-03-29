/**
 * migrate-prescriptions.ts — Scrape prescription list + details → write to Postgres.
 *
 * Pipeline per prescription:
 *   1. Collect CrawlerPrescriptionListRow[] from the prescription list page.
 *      Early-stops once limit is reached. Skips rows where patient code is
 *      absent or ambiguous (0 or 2+ BN codes in the cell — right-to-left safety).
 *   2. Scrape detail page /presc/{DT...} → CrawlerPrescriptionDetail
 *   3. Upsert vietmis_prescriptions (list + detail merged)
 *   4. Upsert vietmis_prescription_medicines (delete + re-insert per prescription)
 *
 * Data sources per field:
 *   patient_code       ← list HTML  (Mã: BN... extracted right-to-left)
 *   diagnosis          ← detail page (authoritative); fallback to list page
 *   reason_for_visit   ← detail page only (Lý do khám)
 *   next_exam_date_raw ← list HTML  (Ngày tái khám)
 *   doctor_name        ← list HTML  (Người lập)
 *   created_date_raw   ← list HTML  (Ngày tạo)
 *   medicines          ← detail page (Tên thuốc, SL, ĐVT, Cách dùng)
 *
 * CLI:
 *   npm run crawler -- --action=migrate-prescriptions --limit=40
 *   npm run crawler -- --action=migrate-prescriptions           (all)
 */

import type { Page } from "playwright";
import { getBrowserContext, closeBrowser } from "./browser";
import { getLoggedInPage } from "./auth";
import { query, closePool } from "../../db/client";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { clearDateRange, setMaxPageSize, goToPage, getPageCount, sortByCreatedDateDesc } from "./page-helpers";
import { extractPrescriptionListRows } from "./prescriptions";
import { scrapePrescDetailTyped } from "./prescription-detail";
import { parseViDateToUnix, sanitizeText } from "./parse-utils";
import type {
  CrawlerPrescriptionListRow,
  CrawlerPrescriptionDetail,
  VietmisPrescriptionInsert,
  VietmisPrescriptionMedicineInsert,
} from "../../shared/schema";

const SVC = "migrate-prescriptions";
const LIST_PATH = "/_a1_1-117_14-presc_2-1.html";

// ── List collection with early stop ──────────────────────────────────────────

/**
 * Collect prescription list rows with early stopping once limit is reached.
 *
 * Skips rows where patientCode is empty:
 *   - 0 BN codes in cell  → no patient linked
 *   - 2+ BN codes in cell → patient name contains a BN-like string (ambiguous)
 *
 * With max page size = 200, limit ≤ 200 requires only one page load.
 */
export async function collectPrescListRows(
  page: Page,
  limit: number | null = null,
): Promise<CrawlerPrescriptionListRow[]> {
  await page.goto(config.vietmis.baseUrl + LIST_PATH, { waitUntil: "networkidle" });
  await clearDateRange(page);
  await sortByCreatedDateDesc(page, SVC);
  await page
    .waitForFunction(
      `(function(){var t=document.querySelector("table tbody");return t&&t.querySelectorAll("tr[data-v]").length>0;})()`,
      { timeout: 10_000 },
    )
    .catch(() => undefined);
  await setMaxPageSize(page, SVC);

  const totalPages = await getPageCount(page);
  logger.info(SVC, `Prescription list: ${totalPages} page(s) | limit=${limit ?? "all"}`);

  const collected: CrawlerPrescriptionListRow[] = [];

  for (let p = 1; p <= totalPages; p++) {
    if (p > 1) await goToPage(page, p);
    const rows = await extractPrescriptionListRows(page);

    for (const row of rows) {
      // Validate patient code format in TypeScript — browser code only extracts.
      // BN + YYMMDD(6) + ID(3+) = BN\d{9,}. Matches current format and future
      // growth when the 3-digit sequential ID overflows to 4+ digits.
      if (!row.patient.patientCode || !/^BN\d{9,}$/.test(row.patient.patientCode)) continue;
      collected.push(row);
      if (limit !== null && collected.length >= limit) return collected;
    }

    logger.info(SVC, `Page ${p}/${totalPages}: ${rows.length} rows scanned, ${collected.length} valid so far`);
  }

  return collected;
}

// ── DB upserts ────────────────────────────────────────────────────────────────

/** Low-level upsert accepting an already-constructed VietmisPrescriptionInsert.
 *  Used by the cron light job which builds rows from ActivityItem without a detail scrape. */
export async function upsertPrescriptionRow(p: VietmisPrescriptionInsert): Promise<void> {
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, row_id, reason_for_visit, diagnosis,
        next_exam_date_raw, next_exam_date, doctor_name,
        created_date_raw, created_at_unix, first_synced_at, last_synced_at, raw_data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW(),NOW(),$11)
     ON CONFLICT (prescription_code) DO UPDATE SET
       patient_code       = EXCLUDED.patient_code,
       row_id             = COALESCE(EXCLUDED.row_id,             vietmis_prescriptions.row_id),
       reason_for_visit   = COALESCE(EXCLUDED.reason_for_visit,   vietmis_prescriptions.reason_for_visit),
       diagnosis          = COALESCE(EXCLUDED.diagnosis,          vietmis_prescriptions.diagnosis),
       next_exam_date_raw = COALESCE(EXCLUDED.next_exam_date_raw, vietmis_prescriptions.next_exam_date_raw),
       next_exam_date     = COALESCE(EXCLUDED.next_exam_date,     vietmis_prescriptions.next_exam_date),
       doctor_name        = COALESCE(EXCLUDED.doctor_name,        vietmis_prescriptions.doctor_name),
       created_date_raw   = COALESCE(EXCLUDED.created_date_raw,   vietmis_prescriptions.created_date_raw),
       created_at_unix    = COALESCE(EXCLUDED.created_at_unix,    vietmis_prescriptions.created_at_unix),
       raw_data           = EXCLUDED.raw_data,
       last_synced_at     = NOW()`,
    [
      p.prescription_code, p.patient_code, p.row_id,
      p.reason_for_visit, p.diagnosis,
      p.next_exam_date_raw, p.next_exam_date, p.doctor_name,
      p.created_date_raw, p.created_at_unix, p.raw_data,
    ],
  );
  // Populate FK (idempotent — only fills NULL)
  await query(
    `UPDATE vietmis_prescriptions pr
        SET vietmis_patient_id = vp.id
       FROM vietmis_patients vp
      WHERE pr.patient_code = vp.patient_code
        AND pr.prescription_code = $1
        AND pr.vietmis_patient_id IS NULL`,
    [p.prescription_code],
  );
}

export async function upsertPrescription(
  listRow: CrawlerPrescriptionListRow,
  detail: CrawlerPrescriptionDetail,
): Promise<void> {
  const p: VietmisPrescriptionInsert = {
    prescription_code:  listRow.prescriptionCode,
    patient_code:       listRow.patient.patientCode,
    row_id:             listRow.rowId || null,
    reason_for_visit:   sanitizeText(detail.reasonForVisit) || null,
    // detail page diagnosis is authoritative; fall back to list page value
    diagnosis:          sanitizeText(detail.diagnosis || listRow.diagnosis) || null,
    next_exam_date_raw: listRow.revisitDateRaw || null,
    next_exam_date:     parseViDateToUnix(listRow.revisitDateRaw),
    doctor_name:        sanitizeText(listRow.doctorName) || null,
    created_date_raw:   listRow.createdDateRaw || null,
    created_at_unix:    listRow.createdAtUnix,
    first_synced_at:    new Date(),
    last_synced_at:     new Date(),
    raw_data:           { list: listRow, detail },
  };

  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, row_id, reason_for_visit, diagnosis,
        next_exam_date_raw, next_exam_date, doctor_name,
        created_date_raw, created_at_unix, first_synced_at, last_synced_at, raw_data)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW(),NOW(),$11)
     ON CONFLICT (prescription_code) DO UPDATE SET
       patient_code       = EXCLUDED.patient_code,
       row_id             = COALESCE(EXCLUDED.row_id,             vietmis_prescriptions.row_id),
       reason_for_visit   = COALESCE(EXCLUDED.reason_for_visit,   vietmis_prescriptions.reason_for_visit),
       diagnosis          = COALESCE(EXCLUDED.diagnosis,          vietmis_prescriptions.diagnosis),
       next_exam_date_raw = COALESCE(EXCLUDED.next_exam_date_raw, vietmis_prescriptions.next_exam_date_raw),
       next_exam_date     = COALESCE(EXCLUDED.next_exam_date,     vietmis_prescriptions.next_exam_date),
       doctor_name        = COALESCE(EXCLUDED.doctor_name,        vietmis_prescriptions.doctor_name),
       created_date_raw   = COALESCE(EXCLUDED.created_date_raw,   vietmis_prescriptions.created_date_raw),
       created_at_unix    = COALESCE(EXCLUDED.created_at_unix,    vietmis_prescriptions.created_at_unix),
       raw_data           = EXCLUDED.raw_data,
       last_synced_at     = NOW()`,
    [
      p.prescription_code, p.patient_code, p.row_id,
      p.reason_for_visit, p.diagnosis,
      p.next_exam_date_raw, p.next_exam_date, p.doctor_name,
      p.created_date_raw, p.created_at_unix, p.raw_data,
    ],
  );
  // Populate FK (idempotent — only fills NULL)
  await query(
    `UPDATE vietmis_prescriptions pr
        SET vietmis_patient_id = vp.id
       FROM vietmis_patients vp
      WHERE pr.patient_code = vp.patient_code
        AND pr.prescription_code = $1
        AND pr.vietmis_patient_id IS NULL`,
    [p.prescription_code],
  );
}

/**
 * Replace all medicine rows for a prescription (delete + re-insert).
 * Simpler than per-row upsert: prescription medicines don't change independently.
 */
export async function upsertPrescriptionMedicines(
  prescriptionCode: string,
  medicines: CrawlerPrescriptionDetail["medicines"],
): Promise<void> {
  await query(
    "DELETE FROM vietmis_prescription_medicines WHERE prescription_code = $1",
    [prescriptionCode],
  );

  for (let i = 0; i < medicines.length; i++) {
    const med = medicines[i];
    const m: VietmisPrescriptionMedicineInsert = {
      prescription_code: prescriptionCode,
      sort_order:        i,
      medicine_id_raw:   med.medicineIdRaw || null,
      medicine_id:       med.medicineId,
      name:              sanitizeText(med.name),
      quantity:          med.quantity,
      unit:              sanitizeText(med.unit) || null,
      usage:             sanitizeText(med.usage) || null,
    };
    await query(
      `INSERT INTO vietmis_prescription_medicines
         (prescription_code, sort_order, medicine_id_raw, medicine_id, name, quantity, unit, usage)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (prescription_code, sort_order) DO UPDATE SET
         medicine_id_raw = EXCLUDED.medicine_id_raw,
         medicine_id     = EXCLUDED.medicine_id,
         name            = EXCLUDED.name,
         quantity        = EXCLUDED.quantity,
         unit            = EXCLUDED.unit,
         usage           = EXCLUDED.usage`,
      [
        m.prescription_code, m.sort_order, m.medicine_id_raw, m.medicine_id,
        m.name, m.quantity, m.unit, m.usage,
      ],
    );
  }
  // Populate FK on all medicine rows for this prescription (idempotent)
  await query(
    `UPDATE vietmis_prescription_medicines pm
        SET vietmis_prescription_id = pr.id
       FROM vietmis_prescriptions pr
      WHERE pm.prescription_code = pr.prescription_code
        AND pm.prescription_code = $1
        AND pm.vietmis_prescription_id IS NULL`,
    [prescriptionCode],
  );
}

// ── Main CLI action ───────────────────────────────────────────────────────────

export async function crawlerMigratePrescriptions(): Promise<void> {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? "true"];
    }),
  );
  const limit = args.limit ? Number.parseInt(args.limit, 10) : null;

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  logger.info(SVC, `Collecting prescription list${limit !== null ? ` (limit=${limit})` : " (all)"}...`);
  const listRows = await collectPrescListRows(page, limit);
  logger.info(SVC, `Migrating ${listRows.length} prescriptions to DB...`);

  let passed = 0;
  let failed = 0;

  for (let i = 0; i < listRows.length; i++) {
    const row = listRows[i];
    const t0 = Date.now();
    try {
      const detail = await scrapePrescDetailTyped(page, row.prescriptionCode);
      await upsertPrescription(row, detail);
      await upsertPrescriptionMedicines(row.prescriptionCode, detail.medicines);
      passed++;
      logger.info(
        SVC,
        `${i + 1}/${listRows.length} ${row.prescriptionCode}: ${detail.medicines.length} med(s) → DB (${Date.now() - t0}ms)`,
      );
    } catch (err) {
      failed++;
      logger.error(SVC, `Failed: ${row.prescriptionCode}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  logger.info(SVC, `Done: ${passed} upserted, ${failed} failed / ${listRows.length} total`);
  await closeBrowser();
  await closePool();
}
