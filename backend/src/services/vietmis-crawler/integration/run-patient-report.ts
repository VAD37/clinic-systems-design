/**
 * run-patient-report.ts — Live scrape: full patient profile + all prescriptions with medicines.
 *
 * Primary data source for Zalo message preparation.
 * Always prefer this over the DB report when freshness matters — nurses may update
 * notes or prescriptions for up to 30 minutes after an examination.
 *
 * Args:
 *   --patient=BN...   (required) patient code to report
 *
 * CLI:
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-patient-report.ts --patient=BN260225002
 *   make report-patient BN=BN260225002
 */

import { getBrowserContext, closeBrowser } from "../browser";
import { getLoggedInPage } from "../auth";
import { scrapePatientProfile } from "../patient-detail";
import { scrapePrescDetailTyped } from "../prescription-detail";
import type { CrawlerPrescriptionDetail } from "../../../shared/schema";

// ── Args ────────────────────────────────────────────────────────────────────────

const patientArg = process.argv.find((a) => a.startsWith("--patient="))?.split("=")[1]?.trim();

if (!patientArg || !/^BN\d{9,}$/.test(patientArg)) {
  console.error("Usage: run-patient-report.ts --patient=BN<digits>");
  console.error("Example: --patient=BN260225002");
  process.exit(1);
}

// ── Formatting helpers ───────────────────────────────────────────────────────────

const HR  = "─".repeat(54);
const HR2 = "═".repeat(54);

function field(label: string, value: string): void {
  if (!value) return;
  console.log(`  ${label.padEnd(14)}: ${value}`);
}

// ── Main ────────────────────────────────────────────────────────────────────────

async function run(): Promise<void> {
  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  console.log(`\n${HR2}`);
  console.log(`[PLAYWRIGHT] Patient report — ${patientArg}`);
  console.log(HR2);

  // ── 1. Scrape patient profile (includes exam list with DT codes) ──────────────
  const profile = await scrapePatientProfile(page, patientArg!);

  console.log(`\n${HR}`);
  console.log(`${profile.patientId}  —  ${profile.name}`);
  console.log(HR);
  field("Giới tính",  profile.gender);
  field("Điện thoại", profile.phone);
  field("Địa chỉ",    profile.address);
  field("Nghề nghiệp",profile.job);
  if (profile.notes) {
    console.log(`  Ghi chú       :`);
    for (const line of profile.notes.split("\n")) {
      console.log(`                  ${line}`);
    }
  }
  if (profile.attachedFiles.length > 0) {
    console.log(`  Files đính kèm: ${profile.attachedFiles.length} file(s)`);
    for (const f of profile.attachedFiles) {
      console.log(`    • [${f.fileType}] ${f.title}  (${f.date})`);
    }
  }

  // ── 2. Scrape each prescription from exam history ─────────────────────────────
  const examCodes = profile.exams
    .map((e) => e.prescriptionId)
    .filter((id) => /^DT\d{9,}$/.test(id));

  console.log(`\n  Prescriptions: ${examCodes.length} total`);

  if (examCodes.length === 0) {
    console.log("  (no prescriptions found in exam history)");
  } else {
    for (let i = 0; i < examCodes.length; i++) {
      const code = examCodes[i];
      const exam = profile.exams.find((e) => e.prescriptionId === code)!;

      let detail: CrawlerPrescriptionDetail | null = null;
      try {
        detail = await scrapePrescDetailTyped(page, code);
      } catch (err) {
        console.log(`\n  ┌─ [${i + 1}/${examCodes.length}] ${code}  ${exam.date}`);
        console.log(`  │   [ERROR] ${err instanceof Error ? err.message : String(err)}`);
        console.log(`  └${"─".repeat(50)}`);
        continue;
      }

      console.log(`\n  ┌─ [${i + 1}/${examCodes.length}] ${code}  ${exam.date}`);
      if (detail.reasonForVisit) console.log(`  │   Lý do khám : ${detail.reasonForVisit}`);
      const dx = detail.diagnosis || exam.diagnosis;
      if (dx)               console.log(`  │   Chẩn đoán  : ${dx}`);
      if (exam.note)        console.log(`  │   Lời dặn    : ${exam.note}`);
      if (exam.revisitDate) console.log(`  │   Tái khám   : ${exam.revisitDate}`);

      if (detail.medicines.length === 0) {
        console.log(`  │   Medicines  : (none)`);
      } else {
        console.log(`  │   Medicines  : ${detail.medicines.length} item(s)`);
        detail.medicines.forEach((m, idx) => {
          const qty = m.quantity !== null ? `${m.quantity} ${m.unit}` : m.unit;
          console.log(`  │     ${idx}. ${m.name}  ×${qty}  — ${m.usage}`);
        });
      }
      console.log(`  └${"─".repeat(50)}`);
    }
  }

  console.log(`\n${HR2}\n`);

  await closeBrowser();
}

run().catch(async (err) => {
  console.error("[patient-report] fatal:", err);
  await closeBrowser().catch(() => undefined);
  process.exit(1);
});
