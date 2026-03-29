/**
 * run-db-report.ts — DB hot load: patient + prescriptions + medicines from Postgres.
 *
 * Fallback data source only. For Zalo message preparation, always prefer run-patient-report.ts
 * (playwright live scrape) to ensure freshness — nurses may update notes/prescriptions
 * for up to 30 minutes after an examination.
 *
 * Args:
 *   --patient=BN...   single patient (optional; omit for all)
 *   --limit=N         max patients to show (default: 50)
 *
 * CLI:
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-db-report.ts
 *   npx tsx --env-file=../.env src/services/crawler/integration/run-db-report.ts --patient=BN260225002
 *   make report-db
 *   make report-db BN=BN260225002
 */

import { query, getPool, closePool } from "../../../db/client";

// ── Args ────────────────────────────────────────────────────────────────────────

const args = Object.fromEntries(
  process.argv.slice(2)
    .filter((a) => a.startsWith("--"))
    .map((a) => {
      const [k, ...v] = a.slice(2).split("=");
      return [k, v.join("=")];
    }),
);

const patientFilter: string | null = args["patient"] ?? null;
const limitPatients = args["limit"] ? Number.parseInt(args["limit"], 10) : 50;

if (patientFilter && !/^BN\d{9,}$/.test(patientFilter)) {
  console.error(`Invalid patient code: "${patientFilter}". Expected BN + 9+ digits.`);
  process.exit(1);
}

// ── Formatting helpers ───────────────────────────────────────────────────────────

const HR  = "─".repeat(54);
const HR2 = "═".repeat(54);

function field(label: string, value: string | null | undefined): void {
  if (!value) return;
  console.log(`  ${label.padEnd(14)}: ${value}`);
}

// ── Types ────────────────────────────────────────────────────────────────────────

type PatientRow = {
  patient_code:       string;
  full_name:          string | null;
  gender:             string | null;
  phone_normalized:   string | null;
  address:            string | null;
  job:                string | null;
  notes:              string | null;
  created_date_raw:   string | null;
  last_exam_date_raw: string | null;
};

type PrescRow = {
  prescription_code:  string;
  patient_code:       string;
  created_date_raw:   string | null;
  diagnosis:          string | null;
  reason_for_visit:   string | null;
  doctor_name:        string | null;
  next_exam_date_raw: string | null;
};

type MedRow = {
  prescription_code: string;
  sort_order:        number;
  name:              string | null;
  quantity:          number | null;
  unit:              string | null;
  usage:             string | null;
};

// ── Main ────────────────────────────────────────────────────────────────────────

async function run(): Promise<void> {
  getPool();

  console.log(`\n${HR2}`);
  console.log(`[DB] Patient report${patientFilter ? ` — ${patientFilter}` : ` — all (limit ${limitPatients})`}`);
  console.log(HR2);

  // ── Query 1: patients ─────────────────────────────────────────────────────────
  const patientResult = await query<PatientRow>(
    `SELECT patient_code, full_name, gender, phone_normalized,
            address, job, notes, created_date_raw, last_exam_date_raw
     FROM vietmis_patients
     WHERE ($1::text IS NULL OR patient_code = $1)
     ORDER BY patient_code
     LIMIT $2`,
    [patientFilter, limitPatients],
  );

  const patients = patientResult.rows;

  if (patients.length === 0) {
    console.log("\n  (no patients found in DB)");
    await closePool();
    return;
  }

  const codes = patients.map((p) => p.patient_code);

  // ── Query 2: prescriptions + medicines (single JOIN) ──────────────────────────
  const prescResult = await query<PrescRow & MedRow>(
    `SELECT
       pr.prescription_code, pr.patient_code,
       pr.created_date_raw, pr.diagnosis, pr.reason_for_visit,
       pr.doctor_name, pr.next_exam_date_raw,
       m.sort_order, m.name, m.quantity, m.unit, m.usage
     FROM vietmis_prescriptions pr
     LEFT JOIN vietmis_prescription_medicines m
       ON m.prescription_code = pr.prescription_code
     WHERE pr.patient_code = ANY($1)
     ORDER BY pr.patient_code, pr.created_date_raw, m.sort_order`,
    [codes],
  );

  // ── Group prescriptions and medicines in JS ───────────────────────────────────
  const prescMap = new Map<string, Map<string, { presc: PrescRow; meds: MedRow[] }>>();

  for (const row of prescResult.rows) {
    if (!prescMap.has(row.patient_code)) {
      prescMap.set(row.patient_code, new Map());
    }
    const patientPrescs = prescMap.get(row.patient_code)!;

    if (!patientPrescs.has(row.prescription_code)) {
      patientPrescs.set(row.prescription_code, {
        presc: {
          prescription_code:  row.prescription_code,
          patient_code:       row.patient_code,
          created_date_raw:   row.created_date_raw,
          diagnosis:          row.diagnosis,
          reason_for_visit:   row.reason_for_visit,
          doctor_name:        row.doctor_name,
          next_exam_date_raw: row.next_exam_date_raw,
        },
        meds: [],
      });
    }

    // Only add medicine if row has medicine data (LEFT JOIN may produce null row)
    if (row.name !== null || row.sort_order !== null) {
      patientPrescs.get(row.prescription_code)!.meds.push({
        prescription_code: row.prescription_code,
        sort_order:        row.sort_order,
        name:              row.name,
        quantity:          row.quantity,
        unit:              row.unit,
        usage:             row.usage,
      });
    }
  }

  // ── Print ─────────────────────────────────────────────────────────────────────
  let totalPrescs = 0;
  let totalMeds   = 0;

  for (const p of patients) {
    console.log(`\n${HR}`);
    console.log(`${p.patient_code}  —  ${p.full_name ?? "(no name)"}`);
    console.log(HR);
    field("Giới tính",  p.gender);
    field("Điện thoại", p.phone_normalized);
    field("Địa chỉ",    p.address);
    field("Nghề nghiệp",p.job);
    field("Ngày tạo",   p.created_date_raw);
    field("Khám gần",   p.last_exam_date_raw);
    if (p.notes) {
      console.log(`  Ghi chú       :`);
      for (const line of p.notes.split("\n")) {
        console.log(`                  ${line}`);
      }
    }

    const patientPrescs = prescMap.get(p.patient_code);
    const prescEntries  = patientPrescs ? [...patientPrescs.values()] : [];
    totalPrescs += prescEntries.length;

    console.log(`\n  Prescriptions: ${prescEntries.length} total`);

    if (prescEntries.length === 0) {
      console.log("  (no prescriptions in DB)");
    } else {
      prescEntries.forEach(({ presc, meds }, i) => {
        totalMeds += meds.length;
        console.log(`\n  ┌─ [${i + 1}/${prescEntries.length}] ${presc.prescription_code}  ${presc.created_date_raw ?? ""}`);
        if (presc.reason_for_visit) console.log(`  │   Lý do khám : ${presc.reason_for_visit}`);
        if (presc.diagnosis)        console.log(`  │   Chẩn đoán  : ${presc.diagnosis}`);
        if (presc.doctor_name)      console.log(`  │   Bác sĩ     : ${presc.doctor_name}`);
        if (presc.next_exam_date_raw) console.log(`  │   Tái khám   : ${presc.next_exam_date_raw}`);

        if (meds.length === 0) {
          console.log(`  │   Medicines  : (none)`);
        } else {
          console.log(`  │   Medicines  : ${meds.length} item(s)`);
          for (const m of meds) {
            const qty = m.quantity !== null ? `${m.quantity} ${m.unit ?? ""}` : (m.unit ?? "");
            console.log(`  │     ${m.sort_order}. ${m.name}  ×${qty}  — ${m.usage ?? ""}`);
          }
        }
        console.log(`  └${"─".repeat(50)}`);
      });
    }
  }

  console.log(`\n${HR2}`);
  console.log(`Summary: ${patients.length} patient(s), ${totalPrescs} prescription(s), ${totalMeds} medicine row(s)`);
  console.log(HR2 + "\n");

  await closePool();
}

run().catch(async (err) => {
  console.error("[db-report] fatal:", err);
  await closePool().catch(() => undefined);
  process.exit(1);
});
