/**
 * services/healthcheck/alert-state.ts — Dedup + recovery for the near-real-time
 * health alerts. The job now runs every ~15 min; without dedup an ongoing outage
 * would email every run. `alert_state` remembers which checks are currently down
 * and when each was last emailed, so we alert on:
 *   - a NEW down check (wasn't down before)               → alert now
 *   - a still-down check whose last alert is stale        → re-alert (repeatMs)
 *   - a check that WAS down and is now healthy/absent      → one "recovered" notice
 * Every check is tracked independently by name, so a persistent down on one check
 * never suppresses a fresh alert on another.
 *
 * The table self-creates on API startup (ensureAlertStateTable) because prod
 * `make prod-deploy` rebuilds/restarts without running db:init.
 */

import { query } from "../../db/client";
import type { HealthCheck, HealthReport } from "./report";

/** One row of remembered alert state (only currently-down checks are tracked). */
export interface AlertState {
  checkName: string;
  detail: string;
  /** Epoch ms of the last time this check's alert was emailed; null = not yet. */
  lastAlertedAtMs: number | null;
}

export interface AlertDecision {
  /** Down checks to email now (new, or re-alert due). */
  toAlert: HealthCheck[];
  /** Names of checks that were down and are now healthy — a recovery notice. */
  recovered: string[];
  /** Full next state to persist: one entry per currently-down check. */
  nextStates: AlertState[];
}

/**
 * Pure alert decision. Compares the previous remembered state to the current
 * checks and decides what to email. No I/O — unit-tested directly.
 */
export function decideAlerts(
  prev: AlertState[],
  checks: HealthCheck[],
  nowMs: number,
  repeatMs: number,
): AlertDecision {
  const prevByName = new Map(prev.map((s) => [s.checkName, s]));
  const downChecks = checks.filter((c) => c.severity === "down");
  const downNames = new Set(downChecks.map((c) => c.name));

  const toAlert: HealthCheck[] = [];
  const nextStates: AlertState[] = [];

  for (const c of downChecks) {
    const prior = prevByName.get(c.name);
    const isNew = prior === undefined;
    const neverAlerted = prior !== undefined && prior.lastAlertedAtMs === null;
    const stale =
      prior !== undefined &&
      prior.lastAlertedAtMs !== null &&
      nowMs - prior.lastAlertedAtMs >= repeatMs;

    if (isNew || neverAlerted || stale) {
      toAlert.push(c);
      nextStates.push({ checkName: c.name, detail: c.detail, lastAlertedAtMs: nowMs });
    } else {
      // Still down, alerted recently — keep the prior alert time, refresh detail.
      nextStates.push({ checkName: c.name, detail: c.detail, lastAlertedAtMs: prior.lastAlertedAtMs });
    }
  }

  const recovered: string[] = [];
  for (const s of prev) {
    if (!downNames.has(s.checkName)) recovered.push(s.checkName);
  }

  return { toAlert, recovered, nextStates };
}

/** Idempotent — create the alert_state table if it doesn't exist. Safe on every boot. */
export async function ensureAlertStateTable(): Promise<void> {
  await query(`
    CREATE TABLE IF NOT EXISTS alert_state (
      check_name      TEXT        PRIMARY KEY,
      severity        TEXT        NOT NULL,
      detail          TEXT,
      since           TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_alerted_at TIMESTAMPTZ,
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

/**
 * Load prior state, decide, persist the new state (delete recovered, upsert
 * still/newly-down), and return what to email. `since` is only set on first
 * insert, so it reflects when the incident began.
 */
export async function reconcileAlerts(
  report: HealthReport,
  nowMs: number,
  repeatMs: number,
): Promise<{ toAlert: HealthCheck[]; recovered: string[] }> {
  // Self-heal the table here too (cheap no-op once it exists) so dedup never
  // silently degrades if the boot-time ensure lost a race with DB availability.
  await ensureAlertStateTable();
  const rows = await query<{ check_name: string; detail: string | null; last_alerted_at: Date | null }>(
    `SELECT check_name, detail, last_alerted_at FROM alert_state`,
  );
  const prev: AlertState[] = rows.rows.map((r) => ({
    checkName: r.check_name,
    detail: r.detail ?? "",
    lastAlertedAtMs: r.last_alerted_at ? r.last_alerted_at.getTime() : null,
  }));

  const { toAlert, recovered, nextStates } = decideAlerts(prev, report.checks, nowMs, repeatMs);

  if (recovered.length > 0) {
    await query(`DELETE FROM alert_state WHERE check_name = ANY($1)`, [recovered]);
  }
  for (const s of nextStates) {
    const alertedIso = s.lastAlertedAtMs !== null ? new Date(s.lastAlertedAtMs).toISOString() : null;
    await query(
      `INSERT INTO alert_state (check_name, severity, detail, last_alerted_at, updated_at)
       VALUES ($1, 'down', $2, $3::timestamptz, now())
       ON CONFLICT (check_name) DO UPDATE
         SET severity        = 'down',
             detail          = EXCLUDED.detail,
             last_alerted_at  = EXCLUDED.last_alerted_at,
             updated_at       = now()`,
      [s.checkName, s.detail, alertedIso],
    );
  }

  return { toAlert, recovered };
}
