/**
 * migrate-timestamptz.ts — Migrate BIGINT unix timestamps and TEXT dates to TIMESTAMPTZ.
 *
 * Converts:
 *   vietmis_prescriptions.created_at_unix (BIGINT) → created_at (TIMESTAMPTZ)
 *   vietmis_prescriptions.next_exam_date (BIGINT)  → next_exam_date_at (TIMESTAMPTZ)
 *   clients.last_examination_date (TEXT)            → TIMESTAMPTZ
 *   clients.next_examination_date (TEXT)            → TIMESTAMPTZ
 *
 * Also migrates workflow event payloads from next_exam_date_unix to next_exam_date_iso.
 *
 * Usage:
 *   tsx --env-file=../.env src/db/migrate-timestamptz.ts --confirm
 *
 * Safety: requires --confirm flag. Transaction-wrapped — all or nothing.
 */

import { query, closePool } from "./client";

async function migrate(): Promise<void> {
  if (!process.argv.includes("--confirm")) {
    console.log("Dry run — pass --confirm to execute migration.");
    console.log("Changes:");
    console.log("  1. vietmis_prescriptions: created_at_unix → created_at (TIMESTAMPTZ)");
    console.log("  2. vietmis_prescriptions: next_exam_date → next_exam_date_at (TIMESTAMPTZ)");
    console.log("  3. clients: last_examination_date TEXT → TIMESTAMPTZ");
    console.log("  4. clients: next_examination_date TEXT → TIMESTAMPTZ");
    console.log("  5. workflow event payloads: next_exam_date_unix → next_exam_date_iso");
    console.log("  6. Recreate index vpresc_patient_latest_idx");
    console.log("  7. Bump schema_version to 0.10.0");
    return;
  }

  console.log("[migrate-timestamptz] Starting migration...");

  await query("BEGIN");

  try {
    // ── 1. vietmis_prescriptions: add new TIMESTAMPTZ columns ────────────────
    console.log("[1/7] Adding TIMESTAMPTZ columns to vietmis_prescriptions...");
    await query("ALTER TABLE vietmis_prescriptions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ");
    await query("ALTER TABLE vietmis_prescriptions ADD COLUMN IF NOT EXISTS next_exam_date_at TIMESTAMPTZ");

    // Populate from old BIGINT columns
    await query(`
      UPDATE vietmis_prescriptions
         SET created_at = to_timestamp(created_at_unix)
       WHERE created_at_unix IS NOT NULL AND created_at IS NULL
    `);
    await query(`
      UPDATE vietmis_prescriptions
         SET next_exam_date_at = to_timestamp(next_exam_date)
       WHERE next_exam_date IS NOT NULL AND next_exam_date_at IS NULL
    `);

    // Drop old columns
    await query("ALTER TABLE vietmis_prescriptions DROP COLUMN IF EXISTS created_at_unix");
    await query("ALTER TABLE vietmis_prescriptions DROP COLUMN IF EXISTS next_exam_date");

    // ── 2. clients: convert TEXT → TIMESTAMPTZ ──────────────────────────────
    console.log("[2/7] Converting clients date columns to TIMESTAMPTZ...");

    // Add temp columns
    await query("ALTER TABLE clients ADD COLUMN IF NOT EXISTS last_examination_date_new TIMESTAMPTZ");
    await query("ALTER TABLE clients ADD COLUMN IF NOT EXISTS next_examination_date_new TIMESTAMPTZ");

    // Populate: YYYY-MM-DD text casts cleanly to date
    await query(`
      UPDATE clients
         SET last_examination_date_new = last_examination_date::date::timestamptz
       WHERE last_examination_date IS NOT NULL
         AND last_examination_date ~ '^\\d{4}-\\d{2}-\\d{2}$'
    `);
    await query(`
      UPDATE clients
         SET next_examination_date_new = next_examination_date::date::timestamptz
       WHERE next_examination_date IS NOT NULL
         AND next_examination_date ~ '^\\d{4}-\\d{2}-\\d{2}$'
    `);

    // Drop old, rename new
    await query("ALTER TABLE clients DROP COLUMN last_examination_date");
    await query("ALTER TABLE clients DROP COLUMN next_examination_date");
    await query("ALTER TABLE clients RENAME COLUMN last_examination_date_new TO last_examination_date");
    await query("ALTER TABLE clients RENAME COLUMN next_examination_date_new TO next_examination_date");

    // ── 3. Recreate index ────────────────────────────────────────────────────
    console.log("[3/7] Recreating prescription latest-lookup index...");
    await query("DROP INDEX IF EXISTS vpresc_patient_latest_idx");
    await query(`
      CREATE INDEX vpresc_patient_latest_idx
        ON vietmis_prescriptions (patient_code, created_at DESC NULLS LAST, id DESC)
    `);

    // ── 4. Migrate workflow event payloads ───────────────────────────────────
    console.log("[4/7] Migrating workflow event payloads...");
    await query(`
      UPDATE patient_workflow_events
         SET payload = jsonb_set(
               payload - 'next_exam_date_unix',
               '{next_exam_date_iso}',
               to_jsonb(to_char(to_timestamp((payload->>'next_exam_date_unix')::bigint) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
             )
       WHERE payload ? 'next_exam_date_unix'
         AND (payload->>'next_exam_date_unix') IS NOT NULL
    `);

    // ── 5. Bump schema version ──────────────────────────────────────────────
    console.log("[5/7] Bumping schema_version to 0.10.0...");
    await query(`
      INSERT INTO clinic_config (key, value) VALUES ('schema_version', '0.10.0')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
    `);

    console.log("[6/7] Committing transaction...");
    await query("COMMIT");

    console.log("[migrate-timestamptz] Migration complete.");
  } catch (err) {
    await query("ROLLBACK");
    console.error("[migrate-timestamptz] Migration failed — rolled back:", err);
    process.exit(1);
  }
}

migrate()
  .catch((err) => { console.error("[migrate-timestamptz] Fatal error:", err); process.exit(1); })
  .finally(() => closePool());
