/**
 * run-clients-clinical-view-test.ts — Integration test for v_clients_clinical.
 *
 * Verifies the NocoDB-facing clinical clients view:
 * - profile fields (uuid, code, phone, tags, notes, profile photo)
 * - latest prescription selection
 * - latest diagnosis and medicine multiline summary
 * - ISO 8601 UTC date formatting
 *
 * Run: npm run test:clients:view
 */

import { query, closePool } from "../client";
import { truncateSeedData, insertSeedData } from "../seed/runner";

if (process.env["DB_NAME"] !== "clinic_test") {
  console.error("ABORT: DB_NAME must be clinic_test. Run via: npm run test:clients:view");
  process.exit(1);
}

type ClinicalViewRow = {
  uuid: string;
  vietmis_patient_code: string | null;
  vietmis_patient_ref: string | null;
  phone_normalized: string | null;
  patient_display: string;
  tags: string[];
  agent_notes: string | null;
  profile_photo: string | null;
  latest_prescription_code: string | null;
  last_examination_result: string | null;
  latest_medicines_text: string | null;
  visited_last_30_days: boolean;
  visited_last_90_days: boolean;
  visited_last_year: boolean;
  last_examination_at_iso: string | null;
  proposed_re_examination_at_iso: string | null;
  client_created_at_iso: string;
  client_updated_at_iso: string;
};

let passed = 0;
let failed = 0;

function assertEq(label: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  PASS ✓  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL ✗  ${label}`);
    console.log(`          expected: ${JSON.stringify(expected)}`);
    console.log(`          actual:   ${JSON.stringify(actual)}`);
    failed++;
  }
}

function assertOk(label: string, condition: boolean, actual?: unknown): void {
  if (condition) {
    console.log(`  PASS ✓  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL ✗  ${label}`);
    if (actual !== undefined) {
      console.log(`          actual: ${JSON.stringify(actual)}`);
    }
    failed++;
  }
}

function isIsoUtc(value: string | null): boolean {
  if (!value) return false;
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value);
}

async function getRowByPatientCode(patientCode: string): Promise<ClinicalViewRow | null> {
  const res = await query<ClinicalViewRow>(
    `SELECT *
       FROM v_clients_clinical
      WHERE vietmis_patient_code = $1`,
    [patientCode],
  );
  return res.rows[0] ?? null;
}

async function run(): Promise<void> {
  console.log("\nSeeding clinic_test for clients clinical view test");
  await truncateSeedData();
  await insertSeedData();

  console.log("\nP01 latest exam + medicine summary");
  const p01 = await getRowByPatientCode("BN990101001");
  assertOk("P01 row exists", !!p01);
  if (p01) {
    const expectedAgeP01 = new Date().getUTCFullYear() - 1949;

    assertEq("P01 latest prescription", p01.latest_prescription_code, "DT990101002");
    assertEq(
      "P01 latest diagnosis",
      p01.last_examination_result,
      "Gãy lại xương đùi P/ KHX 2 năm mổ 06/09/2025",
    );
    assertEq("P01 patient ref", p01.vietmis_patient_ref, "/patient/BN990101001");
    assertEq("P01 phone", p01.phone_normalized, "+84900000000");
    assertEq("P01 agent notes", p01.agent_notes, null);
    assertEq("P01 profile photo", p01.profile_photo, null);

    assertOk(
      "P01 patient display has name age gender",
      p01.patient_display === `Nguyễn Văn An (${expectedAgeP01}, female)`,
      p01.patient_display,
    );

    const meds = p01.latest_medicines_text ?? "";
    const lines = meds === "" ? [] : meds.split("\n");
    assertEq("P01 medicine line count", lines.length, 6);
    assertOk("P01 medicine order line 1", lines[0]?.startsWith("Mobic 7.5mg | 20 viên |"), lines[0]);
    assertOk("P01 medicine order line 2", lines[1]?.startsWith("Zanicidol | 20 viên |"), lines[1]);
    assertOk("P01 medicine order line 6", lines[5]?.startsWith("Regabin | 10 viên |"), lines[5]);

    assertOk("P01 last examination date is ISO UTC", isIsoUtc(p01.last_examination_at_iso), p01.last_examination_at_iso);
    assertEq("P01 visited_last_30_days", p01.visited_last_30_days, true);
    assertEq("P01 visited_last_90_days", p01.visited_last_90_days, true);
    assertEq("P01 visited_last_year", p01.visited_last_year, true);
    assertOk(
      "P01 proposed re-exam date is ISO UTC",
      isIsoUtc(p01.proposed_re_examination_at_iso),
      p01.proposed_re_examination_at_iso,
    );
    assertOk("P01 client_created_at_iso is ISO UTC", isIsoUtc(p01.client_created_at_iso), p01.client_created_at_iso);
    assertOk("P01 client_updated_at_iso is ISO UTC", isIsoUtc(p01.client_updated_at_iso), p01.client_updated_at_iso);
  }

  console.log("\nP05 no prescriptions edge case");
  const p05 = await getRowByPatientCode("BN990101005");
  assertOk("P05 row exists", !!p05);
  if (p05) {
    const expectedAgeP05 = new Date().getUTCFullYear() - 1942;

    assertEq("P05 latest prescription is null", p05.latest_prescription_code, null);
    assertEq("P05 latest diagnosis is null", p05.last_examination_result, null);
    assertEq("P05 medicines summary is null", p05.latest_medicines_text, null);
    assertEq("P05 visited_last_30_days is false", p05.visited_last_30_days, false);
    assertEq("P05 visited_last_90_days is false", p05.visited_last_90_days, false);
    assertEq("P05 visited_last_year is false", p05.visited_last_year, false);
    assertEq("P05 last exam date is null", p05.last_examination_at_iso, null);
    assertEq("P05 proposed re-exam date is null", p05.proposed_re_examination_at_iso, null);
    assertEq("P05 patient ref", p05.vietmis_patient_ref, "/patient/BN990101005");
    assertOk(
      "P05 patient display has name age gender",
      p05.patient_display === `Nguyễn Văn An (${expectedAgeP05}, female)`,
      p05.patient_display,
    );
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed`);

  await truncateSeedData();
  await closePool();

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch(async (err) => {
  console.error("Unexpected error:", err);
  await closePool();
  process.exit(1);
});
