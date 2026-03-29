/**
 * db/seed/runner.ts — Truncate clinic_test tables and insert seed data.
 *
 * Safety guard: only runs against DB_NAME=clinic_test.
 * Idempotent: truncates first, then inserts fresh data every run.
 *
 * Run: npm run db:seed:test
 */

import { query, closePool } from "../client";
import { CLIENTS, VIETMIS_PATIENTS, PRESCRIPTIONS, MEDICINES, WORKFLOW_SEEDS } from "./data";

// ── Safety guard ──────────────────────────────────────────────────────────────

const dbName = process.env["DB_NAME"] ?? "clinic";
if (dbName !== "clinic_test") {
  console.error(`ABORT: DB_NAME=${dbName}. Run with: cross-env DB_NAME=clinic_test`);
  process.exit(1);
}

// ── Truncate (FK order: deepest first) ───────────────────────────────────────

async function truncate(): Promise<void> {
  await query("DELETE FROM patient_workflows    WHERE patient_id::text  LIKE '01960000-5eed-%'");
  await query("DELETE FROM zalo_messages        WHERE zalo_id LIKE 'seed_%'");
  await query("DELETE FROM vietmis_prescription_medicines WHERE prescription_code LIKE 'DT9901%'");
  await query("DELETE FROM vietmis_prescriptions          WHERE prescription_code LIKE 'DT9901%'");
  await query("DELETE FROM vietmis_patients               WHERE patient_code      LIKE 'BN9901%'");
  await query("DELETE FROM clients                        WHERE id::text LIKE '01960000-5eed-%'");
  console.log("[seed] Cleared previous seed rows ✓");
}

// ── Insert helpers ────────────────────────────────────────────────────────────

async function insertClients(): Promise<void> {
  for (const c of CLIENTS) {
    await query(
      `INSERT INTO clients
         (id, patient_code, zalo_contact_id, full_name, birth_year, gender,
          phone_normalized, address, job, profile_image_url,
          latest_prescription_code, next_appointment, tags, agent_notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        c.id, c.patient_code, c.zalo_contact_id, c.full_name, c.birth_year, c.gender,
        c.phone_normalized, c.address, c.job, c.profile_image_url,
        c.latest_prescription_code, c.next_appointment,
        c.tags, c.agent_notes,
      ],
    );
  }
  console.log(`[seed] Inserted ${CLIENTS.length} clients ✓`);
}

async function insertVietmisPatients(): Promise<void> {
  for (const p of VIETMIS_PATIENTS) {
    await query(
      `INSERT INTO vietmis_patients
         (patient_code, client_id, full_name, age_birth_raw, gender_raw, gender,
          phone_raw, phone_normalized, address, job, notes,
          image_url, image_minio_key, created_date_raw, last_exam_date_raw,
          first_synced_at, last_synced_at, raw_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        p.patient_code, p.client_id, p.full_name, p.age_birth_raw, p.gender_raw, p.gender,
        p.phone_raw, p.phone_normalized, p.address, p.job, p.notes,
        p.image_url, p.image_minio_key, p.created_date_raw, p.last_exam_date_raw,
        p.first_synced_at, p.last_synced_at, JSON.stringify(p.raw_data),
      ],
    );
  }
  console.log(`[seed] Inserted ${VIETMIS_PATIENTS.length} vietmis_patients ✓`);
}

async function insertPrescriptions(): Promise<void> {
  for (const p of PRESCRIPTIONS) {
    // Get the vietmis_patient.id for the FK
    const vpRes = await query<{ id: number }>(
      "SELECT id FROM vietmis_patients WHERE patient_code = $1",
      [p.patient_code],
    );
    const vietmisPatientId = vpRes.rows[0]?.id ?? null;

    await query(
      `INSERT INTO vietmis_prescriptions
         (prescription_code, patient_code, vietmis_patient_id, row_id,
          reason_for_visit, diagnosis, next_exam_date_raw, next_exam_date,
          doctor_name, created_date_raw, created_at_unix,
          first_synced_at, last_synced_at, raw_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        p.prescription_code, p.patient_code, vietmisPatientId, p.row_id,
        p.reason_for_visit, p.diagnosis, p.next_exam_date_raw, p.next_exam_date,
        p.doctor_name, p.created_date_raw, p.created_at_unix,
        p.first_synced_at, p.last_synced_at, JSON.stringify(p.raw_data),
      ],
    );
  }
  console.log(`[seed] Inserted ${PRESCRIPTIONS.length} prescriptions ✓`);
}

async function insertMedicines(): Promise<void> {
  for (const m of MEDICINES) {
    const prRes = await query<{ id: number }>(
      "SELECT id FROM vietmis_prescriptions WHERE prescription_code = $1",
      [m.prescription_code],
    );
    const prescriptionId = prRes.rows[0]?.id ?? null;

    await query(
      `INSERT INTO vietmis_prescription_medicines
         (prescription_code, vietmis_prescription_id, sort_order,
          medicine_id_raw, medicine_id, name, quantity, unit, usage)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        m.prescription_code, prescriptionId, m.sort_order,
        m.medicine_id_raw, m.medicine_id, m.name, m.quantity, m.unit, m.usage,
      ],
    );
  }
  console.log(`[seed] Inserted ${MEDICINES.length} medicines ✓`);
}

async function insertWorkflows(): Promise<void> {
  for (const w of WORKFLOW_SEEDS) {
    await query(
      `INSERT INTO patient_workflows
         (id, patient_id, workflow, stage, status, scheduled_at, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        w.id, w.patient_id, w.workflow, w.stage, w.status,
        w.scheduled_at, JSON.stringify(w.metadata),
      ],
    );
  }
  // Refresh tags on all seeded clients from workflow state
  for (const c of CLIENTS) {
    await query(
      `UPDATE clients SET
         tags = ARRAY(
           SELECT CONCAT(workflow, '_', stage, '_', status)
             FROM patient_workflows
            WHERE patient_id = $1
              AND status IN ('pending', 'running', 'paused')
         )
       WHERE id = $1`,
      [c.id],
    );
  }
  console.log(`[seed] Inserted ${WORKFLOW_SEEDS.length} workflows + refreshed tags ✓`);
}

// ── Named exports for use in integration tests ────────────────────────────────

/** Truncate all seed rows (FK order: deepest first). */
export async function truncateSeedData(): Promise<void> {
  await truncate();
}

/** Insert all seed data (clients → patients → prescriptions → medicines → workflows). */
export async function insertSeedData(): Promise<void> {
  await insertClients();
  await insertVietmisPatients();
  await insertPrescriptions();
  await insertMedicines();
  await insertWorkflows();
}

// ── Main ──────────────────────────────────────────────────────────────────────

export async function runSeed(): Promise<void> {
  console.log(`\n=== Seeding clinic_test database ===`);

  await truncateSeedData();
  await insertSeedData();

  console.log("\n[seed] Done ✓");
  console.log("[seed] Scenarios loaded:");
  console.log("  P01 BN990101001 Nguyễn Văn An      — medicine_delivery NOW  (6 medicines, exam +14d)");
  console.log("  P02 BN990101002 Nguyễn Văn An   — return_reminder in 29d (6 medicines, exam +30d)");
  console.log("  P03 BN990101003 Nguyễn Văn An       — medicine_delivery due  (NO phone → skip+log)");
  console.log("  P04 BN990101004 Nguyễn Văn An    — post_checkup in 2d     (exam was yesterday)");
  console.log("  P05 BN990101005 Nguyễn Văn An — no prescriptions      (no workflow)");
  console.log("  P06 BN990101006 Nguyễn Văn An — medicine_delivery due (no next exam date)");
  console.log("  P07 BN990101007 Nguyễn Văn An — return_reminder NOW   (exam tomorrow)");
  console.log("  P08 BN990101008 Nguyễn Văn An        — workflow DONE         (historical)");
}

// ── CLI entry ─────────────────────────────────────────────────────────────────

const argv1 = process.argv[1]?.replace(/\\/g, "/");
if (argv1?.endsWith("seed/runner.ts") || argv1?.endsWith("seed/runner.js")) {
  runSeed()
    .catch((err) => { console.error("[seed] error:", err); process.exit(1); })
    .finally(() => closePool());
}
