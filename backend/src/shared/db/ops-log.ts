/**
 * shared/db/ops-log.ts — the DB severity sink behind logger.setDbLogger().
 *
 * Persists warn + error log lines into the `ops_log` table so the operator / nurses
 * can FILTER BY SEVERITY in NocoDB (info is intentionally dropped — too noisy). The
 * whole point of the setDbLogger seam is that shared/logger.ts must NOT import the
 * DB layer; this module is where the two meet.
 *
 * Loop-safety (critical): every function here swallows its own errors and MUST NOT
 * call logger.warn/error on failure — that would recurse straight back through
 * setDbLogger into this sink. Silent catch only.
 *
 * The table self-creates on startup (ensureOpsLogTable) because prod `make
 * prod-deploy` restarts WITHOUT running db:init — same pattern as
 * services/healthcheck/alert-state.ts `ensureAlertStateTable`.
 */

import { query } from "../../db/client";
import type { LogEntry } from "../logger";

/** True when a table/relation of that name already exists in schema public. */
async function tableExists(name: string): Promise<boolean> {
  const res = await query<{ reg: string | null }>(`SELECT to_regclass($1) AS reg`, [`public.${name}`]);
  return res.rows[0]?.reg !== null && res.rows[0]?.reg !== undefined;
}

/**
 * Idempotent, create-if-absent — create the ops_log table + indexes only when they
 * are genuinely missing. Safe on every boot, and callable from BOTH containers.
 *
 * Permission-safe (BUG #4): `CREATE TABLE IF NOT EXISTS` still requires CREATE on
 * schema public — Postgres runs the schema-level ACL check BEFORE the "does it
 * already exist?" short-circuit, so a role without CREATE (backend-api's clinic_api,
 * which has USAGE-but-no-CREATE) gets "permission denied for schema public" EVEN
 * when the table is already there, throwing and leaving the DB severity sink
 * unwired. Guarding on existence first (mirrors metrics.ts `viewExists`) makes this
 * a clean no-op for clinic_api against the owner-created table: only the DB owner
 * (backend-scheduler's clinic_user, on a fresh deploy where db:init hasn't run) ever
 * reaches the CREATE. clinic_api then wires the sink and INSERTs via its granted
 * INSERT privilege (see db/init.ts).
 */
export async function ensureOpsLogTable(): Promise<void> {
  if (await tableExists("ops_log")) return; // already provisioned by the owner — no-op
  await query(`
    CREATE TABLE IF NOT EXISTS ops_log (
      id       BIGSERIAL    PRIMARY KEY,
      ts       TIMESTAMPTZ  NOT NULL DEFAULT now(),
      level    TEXT         NOT NULL,
      service  TEXT         NOT NULL,
      msg      TEXT         NOT NULL,
      meta     JSONB
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS ops_log_ts_idx    ON ops_log (ts)`);
  await query(`CREATE INDEX IF NOT EXISTS ops_log_level_idx ON ops_log (level)`);
}

/**
 * Write ONE ops_log row for a warn/error entry. info is filtered out here (not in
 * the logger, which forwards every level). Never throws and never logs on failure —
 * the log line is already on disk/console, and recursing into the logger would loop.
 */
export async function insertOpsLog(entry: LogEntry): Promise<void> {
  if (entry.level !== "warn" && entry.level !== "error") return;
  try {
    await query(
      `INSERT INTO ops_log (ts, level, service, msg, meta)
       VALUES ($1::timestamptz, $2, $3, $4, $5)`,
      [
        entry.ts,
        entry.level,
        entry.service,
        entry.message,
        entry.meta !== undefined && entry.meta !== null ? JSON.stringify(entry.meta) : null,
      ],
    );
  } catch {
    // Silent by design — see the loop-safety note above.
  }
}

/**
 * Delete ops_log rows older than `retentionDays` (default 30). Called from the
 * daily-maintenance job. Returns the number of rows removed.
 */
export async function pruneOpsLog(retentionDays = 30): Promise<number> {
  const res = await query(
    `DELETE FROM ops_log WHERE ts < now() - make_interval(days => $1)`,
    [retentionDays],
  );
  return res.rowCount ?? 0;
}
