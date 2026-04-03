/**
 * run-maintenance-live-test.ts — Live integration test for runDailyMaintenance().
 *
 * Corrupts known-good data in the live DB, runs maintenance, asserts repair.
 * No explicit teardown needed — maintenance re-imports from vietmis.vn,
 * restoring the row to canonical state.
 *
 * Safe test patient: BN260225002
 * Safe test prescription: DT260225004
 *
 * Run: npx tsx --env-file=../../.env src/services/scheduler/integration/run-maintenance-live-test.ts
 *   (from backend/ directory)
 */

import { query }                from "../../../db/client";
import { getBrowserContext, closeBrowser } from "../../vietmis-crawler/browser";
import { getLoggedInPage }      from "../../vietmis-crawler/auth";
import { runDailyMaintenance }  from "../daily-maintenance";

const PATIENT_CODE  = "BN260225002";
const PRESC_CODE    = "DT260225004";
const CORRUPT_VALUE = "CORRUPTED_TEST_DO_NOT_LEAVE";

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, condition: (v: unknown) => boolean): void {
  const ok = condition(actual);
  if (ok) {
    console.log(`  PASS ✓  ${label} (actual: ${JSON.stringify(actual)})`);
    passed++;
  } else {
    console.log(`  FAIL ✗  ${label} (actual: ${JSON.stringify(actual)})`);
    failed++;
  }
}

async function main(): Promise<void> {
  console.log(`\nLive maintenance test — patient ${PATIENT_CODE}, prescription ${PRESC_CODE}`);

  // ── 1. Record current good state ─────────────────────────────────────────

  const clientBefore = await query<{
    last_diagnosis: string | null;
    last_examination_date: string | null;
  }>(
    "SELECT last_diagnosis, last_examination_date FROM clients WHERE patient_code = $1",
    [PATIENT_CODE],
  );

  if (clientBefore.rows.length === 0) {
    console.error(`ABORT: patient ${PATIENT_CODE} not found in clients table`);
    process.exit(1);
  }

  const prescBefore = await query<{ diagnosis: string | null }>(
    "SELECT diagnosis FROM vietmis_prescriptions WHERE prescription_code = $1",
    [PRESC_CODE],
  );

  if (prescBefore.rows.length === 0) {
    console.error(`ABORT: prescription ${PRESC_CODE} not found in vietmis_prescriptions table`);
    process.exit(1);
  }

  console.log("  Before:", {
    last_diagnosis:      clientBefore.rows[0]!.last_diagnosis,
    last_examination_date: clientBefore.rows[0]!.last_examination_date,
    presc_diagnosis:     prescBefore.rows[0]!.diagnosis,
  });

  // ── 2. Corrupt the data ───────────────────────────────────────────────────

  await query(
    `UPDATE clients
     SET last_diagnosis = $2, last_examination_date = NULL
     WHERE patient_code = $1`,
    [PATIENT_CODE, CORRUPT_VALUE],
  );

  await query(
    "UPDATE vietmis_prescriptions SET diagnosis = NULL WHERE prescription_code = $1",
    [PRESC_CODE],
  );

  console.log("  Corrupted: last_diagnosis set to CORRUPTED_TEST, last_examination_date set to NULL, presc diagnosis set to NULL");

  // ── 3. Run maintenance ────────────────────────────────────────────────────

  console.log("\n  Running runDailyMaintenance()...");
  const ctx  = await getBrowserContext();
  const page = await getLoggedInPage(ctx);

  try {
    const result = await runDailyMaintenance(page, ctx);
    console.log("  Maintenance result:", {
      patientsRepaired:      result.patientsRepaired,
      prescriptionsRepaired: result.prescriptionsRepaired,
      errorCount:            result.errors.length,
      gapPatients:           result.gapCheckResult?.patients.missingCount ?? "n/a",
      gapPrescriptions:      result.gapCheckResult?.prescriptions.missingCount ?? "n/a",
    });

    if (result.errors.length > 0) {
      console.log("  Errors:", result.errors);
    }
  } finally {
    await closeBrowser();
  }

  // ── 4. Assert repair ──────────────────────────────────────────────────────

  const clientAfter = await query<{
    last_diagnosis: string | null;
    last_examination_date: string | null;
  }>(
    "SELECT last_diagnosis, last_examination_date FROM clients WHERE patient_code = $1",
    [PATIENT_CODE],
  );

  const prescAfter = await query<{ diagnosis: string | null }>(
    "SELECT diagnosis FROM vietmis_prescriptions WHERE prescription_code = $1",
    [PRESC_CODE],
  );

  console.log("\n  After:", {
    last_diagnosis:        clientAfter.rows[0]!.last_diagnosis,
    last_examination_date: clientAfter.rows[0]!.last_examination_date,
    presc_diagnosis:       prescAfter.rows[0]!.diagnosis,
  });

  console.log("\nclient repair assertions");
  check(
    "last_diagnosis restored (not CORRUPTED_TEST)",
    clientAfter.rows[0]!.last_diagnosis,
    (v) => v !== CORRUPT_VALUE,
  );
  check(
    "last_examination_date restored (not NULL)",
    clientAfter.rows[0]!.last_examination_date,
    (v) => v !== null,
  );

  console.log("\nprescription repair assertions");
  check(
    "prescription diagnosis restored (not NULL)",
    prescAfter.rows[0]!.diagnosis,
    (v) => v !== null,
  );
}

main()
  .catch((err) => {
    console.error("Unexpected error:", err);
    failed++;
  })
  .finally(() => {
    if (failed > 0) {
      console.error(`\nFAIL: ${failed} live maintenance test(s) failed`);
      process.exit(1);
    }
    console.log(`\nPASS: ${passed} live maintenance test(s) passed`);
    process.exit(0);
  });
