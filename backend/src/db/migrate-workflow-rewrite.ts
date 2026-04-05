/**
 * migrate-workflow-rewrite.ts — One-time migration: drop old patient_workflows,
 * create new patient_workflows + patient_workflow_events.
 *
 * Runs against any DB. Pass --confirm to bypass the interactive guard.
 * Run: tsx --env-file=../.env src/db/migrate-workflow-rewrite.ts --confirm
 * Test: cross-env DB_NAME=clinic_test tsx --env-file=../.env src/db/migrate-workflow-rewrite.ts --confirm
 */

import { query, closePool } from "./client";
import { config } from "../shared/config";

const dbName = config.db.name;
const confirmed = process.argv.includes("--confirm");
if (!confirmed) {
  console.error(`ABORT: Pass --confirm to run this migration against DB '${dbName}'.`);
  process.exit(1);
}

async function migrate(): Promise<void> {
  console.log("=== Workflow schema rewrite migration ===");

  try {
    console.log("Dropping old tables (CASCADE)...");
    await query("DROP TABLE IF EXISTS patient_workflow_events CASCADE");
    await query("DROP TABLE IF EXISTS patient_workflows CASCADE");
    console.log("  Dropped.");

    console.log("Creating patient_workflows (one row per patient)...");
    await query(`
      CREATE TABLE patient_workflows (
        id           UUID         PRIMARY KEY,
        patient_id   UUID         NOT NULL UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
        patient_code TEXT         NOT NULL UNIQUE,
        created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      )
    `);
    await query("CREATE INDEX pw_patient_code_idx ON patient_workflows (patient_code)");
    console.log("  Created patient_workflows.");

    console.log("Creating patient_workflow_events...");
    await query(`
      CREATE TABLE patient_workflow_events (
        id                UUID         PRIMARY KEY,
        workflow_id       UUID         NOT NULL REFERENCES patient_workflows(id) ON DELETE CASCADE,
        prescription_code TEXT         NOT NULL,
        event_type        TEXT         NOT NULL,
        status            TEXT         NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped')),
        scheduled_at      TIMESTAMPTZ,
        executed_at       TIMESTAMPTZ,
        payload           JSONB        NOT NULL DEFAULT '{}',
        created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        UNIQUE (workflow_id, prescription_code, event_type)
      )
    `);
    await query("CREATE INDEX pwe_workflow_id_idx  ON patient_workflow_events (workflow_id)");
    await query(`CREATE INDEX pwe_status_sched_idx ON patient_workflow_events (status, scheduled_at) WHERE status = 'pending'`);
    await query("CREATE INDEX pwe_type_status_idx  ON patient_workflow_events (event_type, status)");
    console.log("  Created patient_workflow_events.");

    console.log("Migration complete.");
  } finally {
    await closePool();
  }
}

migrate().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
