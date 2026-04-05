/**
 * test-prescriptions.test.ts — Populate clinic_test with prescriptions for already-migrated patients.
 *
 * Collects DT codes from vietmis_patients.raw_data->exams, scrapes each
 * prescription detail, and upserts to DB.
 */

import { describe, test, expect, afterAll } from "vitest";
import { getBrowserContext, closeBrowser } from "../../src/services/vietmis-crawler/browser";
import { getLoggedInPage } from "../../src/services/vietmis-crawler/auth";
import { query, closePool } from "../../src/db/client";
import { scrapePrescDetailTyped } from "../../src/services/vietmis-crawler/prescription-detail";
import { upsertVietmisPrescription, upsertPrescriptionMedicines } from "../../src/services/db-sync/upsert-prescriptions";
import { parseViDateToUnix } from "../../src/services/vietmis-crawler/parse-utils";
import type { CrawlerPrescriptionListRow } from "../../src/shared/schema";
import { logger } from "../../src/shared/logger";
import type { Page } from "playwright";

const SVC = "test-prescriptions";

// ── Collect DT codes from stored patient raw_data ────────────────────────────

interface ExamEntry {
  date: string;
  prescriptionId: string;
  diagnosis: string;
  note: string;
  revisitDate: string;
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

    const exams = data["exams"] as ExamEntry[] | undefined;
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

function buildListRow(patientCode: string, exam: ExamEntry): CrawlerPrescriptionListRow {
  return {
    rowId: "",
    prescriptionCode: exam.prescriptionId,
    patient: {
      name: "",
      patientCode,
      genderRaw: "",
      ageRaw: "",
    },
    diagnosis: exam.diagnosis || "",
    revisitDateRaw: exam.revisitDate || "",
    doctorName: "",
    createdDateRaw: exam.date || "",
    createdAtUnix: parseViDateToUnix(exam.date || ""),
  };
}

// ── Test ──────────────────────────────────────────────────────────────────────

describe("test-prescriptions", () => {
  afterAll(async () => {
    await closeBrowser();
    await closePool();
  });

  test.skip("populate test DB prescriptions from patient exam histories", async () => {
    const codeMap = await collectPrescriptionCodes();
    logger.info(SVC, `Found ${codeMap.size} unique DT codes across all patients`);

    if (codeMap.size === 0) {
      logger.warn(SVC, "No DT codes found — run migration test first");
      // Still pass — no data to process is not a failure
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
      try {
        const detail = await scrapePrescDetailTyped(page, prescCode);
        const listRow = buildListRow(patientCode, exam);
        await upsertVietmisPrescription(listRow, detail);
        await upsertPrescriptionMedicines(prescCode, detail.medicines);
        passed++;
        logger.info(SVC, `${i}/${total} ${prescCode} (${patientCode}): ${detail.medicines.length} med(s) → DB`);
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
    expect(passed).toBeGreaterThan(0);
  }, 300_000);
});
