/**
 * run-test-prescriptions.ts — Populate clinic_test with prescriptions for already-migrated patients.
 *
 * Strategy:
 *   1. Read raw_data->exams from every vietmis_patients row already in the test DB.
 *   2. Collect every unique DT... code found in those exam histories.
 *   3. Scrape the prescription detail page for each code.
 *   4. Upsert vietmis_prescriptions + vietmis_prescription_medicines.
 *
 * This keeps the test DB self-contained: only prescriptions that belong to
 * patients we already imported are touched. No global prescription list crawl.
 *
 * Safety guard: exits immediately if DB_NAME !== 'clinic_test'.
 *
 * Run: npm run migrate:test:prescriptions
 */

import type { Page } from "playwright";
import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage } from "../auth";
import { query, closePool } from "../../../db/client";
import { logger } from "../../../shared/logger";
import { scrapePrescDetailTyped } from "../prescription-detail";
import { upsertVietmisPrescription, upsertPrescriptionMedicines } from "../../db-sync/upsert-prescriptions";
import { parseViDateToUnix } from "../parse-utils";
import type { CrawlerPrescriptionListRow } from "../../../shared/schema";

const SVC = "test-prescriptions";

// ── Safety guard ──────────────────────────────────────────────────────────────

if (process.env["DB_NAME"] !== "clinic_test") {
  console.error("ABORT: DB_NAME is not 'clinic_test'. Run via: npm run migrate:test:prescriptions");
  process.exit(1);
}

// ── Collect DT codes from stored patient raw_data ────────────────────────────

interface ExamEntry {
  date:           string;
  prescriptionId: string;
  diagnosis:      string;
  note:           string;
  revisitDate:    string;
}

interface PatientExamRow {
  patient_code: string;
  exams:        ExamEntry[];
}

async function collectPrescriptionCodes(): Promise<Map<string, { patientCode: string; exam: ExamEntry }>> {
  const res = await query<{ patient_code: string; raw_data: unknown }>(
    `SELECT patient_code, raw_data
       FROM vietmis_patients
      WHERE raw_data IS NOT NULL
      ORDER BY patient_code`,
  );

  const codes = new Map<string, { patientCode: string; exam: ExamEntry }>();

  for (const row of res.rows) {
    const data = row.raw_data as Record<string, unknown> | null;
    if (!data) continue;

    // raw_data stores a CrawlerPatientProfile (camelCase keys)
    const exams = (data["exams"] ?? data["exams"]) as ExamEntry[] | undefined;
    if (!Array.isArray(exams)) continue;

    for (const exam of exams) {
      const code = exam.prescriptionId?.trim();
      if (!code || !/^DT\d+$/.test(code)) continue;
      if (!codes.has(code)) {
        codes.set(code, { patientCode: row.patient_code, exam });
      }
    }
  }

  return codes;
}

// ── Build a minimal list row from patient exam data ───────────────────────────
//
// The exam history table on the patient profile page has:
//   date (Ngày), prescriptionId (Mã đơn thuốc), diagnosis (Chẩn đoán),
//   note (Lời dặn), revisitDate (Ngày tái khám)
//
// We don't have rowId or doctorName here — both are nullable in the schema.

function buildListRow(patientCode: string, exam: ExamEntry): CrawlerPrescriptionListRow {
  return {
    rowId:            "",
    prescriptionCode: exam.prescriptionId,
    patient: {
      name:        "",
      patientCode,
      genderRaw:   "",
      ageRaw:      "",
    },
    diagnosis:        exam.diagnosis || "",
    revisitDateRaw:   exam.revisitDate || "",
    doctorName:       "",
    createdDateRaw:   exam.date || "",
    createdAtUnix:    parseViDateToUnix(exam.date || ""),
  };
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function run(): Promise<void> {
  logger.info(SVC, `DB: ${process.env["DB_NAME"]} — collecting prescription codes from patient raw_data...`);

  const codeMap = await collectPrescriptionCodes();
  logger.info(SVC, `Found ${codeMap.size} unique DT codes across all patients`);

  if (codeMap.size === 0) {
    logger.warn(SVC, "No DT codes found — run migrate:test:patients first");
    await closePool();
    return;
  }

  const context = await getBrowserContext();
  const page: Page = await getLoggedInPage(context);

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const total = codeMap.size;
  let i = 0;

  for (const [prescCode, { patientCode, exam }] of codeMap) {
    i++;
    const t0 = Date.now();
    try {
      const detail = await scrapePrescDetailTyped(page, prescCode);
      const listRow = buildListRow(patientCode, exam);
      await upsertVietmisPrescription(listRow, detail);
      await upsertPrescriptionMedicines(prescCode, detail.medicines);
      passed++;
      logger.info(
        SVC,
        `${i}/${total} ${prescCode} (${patientCode}): ${detail.medicines.length} med(s) → DB (${Date.now() - t0}ms)`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("404") || msg.includes("not found")) {
        skipped++;
        logger.warn(SVC, `${i}/${total} ${prescCode}: not found on site — skipping`);
      } else {
        failed++;
        logger.error(SVC, `${i}/${total} ${prescCode}: FAILED — ${msg}`);
      }
    }
  }

  logger.info(SVC, `Done: ${passed} upserted, ${skipped} skipped, ${failed} failed / ${total} total`);

  await closeBrowser();
  await closePool();

  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error("Unexpected error:", err);
  process.exit(1);
});
