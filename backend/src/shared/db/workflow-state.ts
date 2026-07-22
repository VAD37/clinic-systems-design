/**
 * shared/db/workflow-state.ts — key/value singletons (System 3): the reconcile watermark.
 *
 * `workflow_state` holds the `reconcile_watermark`: the reconciler (services/delivery/
 * reconciler.ts) only backfills `prescription_delivery` events for prescriptions created
 * at/after this timestamp. It is seeded to the DEPLOY timestamp on first read
 * (`readOrSeedWatermark`), so the very first reconcile pass finds no historical candidate
 * and sends nothing — the guard against a day-one mass notification.
 *
 * The table self-creates on scheduler startup (`ensureReconcileWatermarkTable`, Invariant 9)
 * because prod `make prod-deploy` restarts WITHOUT running db:init — same pattern as
 * `ensureOutboxTable`. The DDL text here and the canonical block in db/schema.sql section 8d
 * MUST stay identical.
 */

import { query } from "../../db/client";

/** The single key this module manages. */
const WATERMARK_KEY = "reconcile_watermark";

/**
 * Idempotent — create workflow_state if absent. Safe on every boot. MUST stay
 * byte-identical to db/schema.sql section 8d.
 */
export async function ensureReconcileWatermarkTable(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS workflow_state (
      key        TEXT         PRIMARY KEY,
      value      JSONB        NOT NULL,
      updated_at TIMESTAMPTZ  NOT NULL DEFAULT now()
    )
  `);
}

/**
 * Read the reconcile watermark; if absent, ATOMICALLY seed it to `nowMs` (the deploy
 * timestamp) and return that. Seeding-on-first-read is THE guard that makes the first
 * reconcile pass a no-op for every historical prescription (all created before `nowMs`).
 *
 * The `INSERT ... ON CONFLICT (key) DO NOTHING` then `SELECT` is atomic seed-if-absent:
 * two boots racing the first read cannot double-seed — the loser's INSERT is a no-op and
 * both read back the single seeded value.
 */
export async function readOrSeedWatermark(nowMs: number): Promise<Date> {
  const iso = new Date(nowMs).toISOString();
  await query(
    `INSERT INTO workflow_state (key, value)
     VALUES ($1, jsonb_build_object('at', $2::text))
     ON CONFLICT (key) DO NOTHING`,
    [WATERMARK_KEY, iso],
  );
  const res = await query<{ at: string }>(
    `SELECT value->>'at' AS at FROM workflow_state WHERE key = $1`,
    [WATERMARK_KEY],
  );
  const at = res.rows[0]?.at;
  if (!at) throw new Error("workflow_state: reconcile_watermark missing immediately after seed");
  return new Date(at);
}

/** Overwrite the watermark to `at` (advanced after each reconcile pass). */
export async function writeWatermark(at: Date): Promise<void> {
  await query(
    `INSERT INTO workflow_state (key, value, updated_at)
     VALUES ($1, jsonb_build_object('at', $2::text), now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [WATERMARK_KEY, at.toISOString()],
  );
}
