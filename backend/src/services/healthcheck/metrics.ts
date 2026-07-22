/**
 * services/healthcheck/metrics.ts — the "no Prometheus" monitor system (Phase E).
 *
 * Four read-only SQL views over tables that already exist (clients,
 * patient_workflow_events, scheduler_run_log) give business + ops visibility with
 * no new infrastructure. This module owns:
 *   - ensureMetricViews()  — idempotent CREATE OR REPLACE of the four views. Self-
 *     creates on backend-api startup because `make prod-deploy` restarts WITHOUT
 *     running db:init — same pattern as alert-state.ts ensureAlertStateTable and
 *     ops-log.ts ensureOpsLogTable. The DDL text here MUST stay identical to
 *     db/schema.sql (section 10d).
 *   - collectors           — one typed read per view. Each is independent; the
 *     snapshot wraps every one in .catch(fallback) so a single failing view can
 *     never abort the whole snapshot (same defensive posture as probes.ts).
 *   - getBusinessSnapshot()— composes the four collectors into one object, cached
 *     ~5 min. Feeds the daily digest email (render.ts renderBusinessDigest) and the
 *     GET /health/report `business` section.
 *
 * Pure rendering lives in render.ts; this module is the impure DB side.
 */

import { query } from "../../db/client";

// ── View row shapes (mirror the SQL in db/schema.sql §10d) ───────────────────

/** One ISO week's new-patient count (weeks ordered newest-first, zero-filled). */
export interface WeeklyNewPatientsRow {
  /** Monday of the ISO week, "YYYY-MM-DD". */
  weekStart: string;
  /** ISO year-week label, e.g. "2026-W30". */
  isoWeek: string;
  newPatients: number;
}

/** One VN-local day's outbound patient-message outcomes. */
export interface DailyMessagesRow {
  /** VN-local calendar day, "YYYY-MM-DD". */
  day: string;
  sent: number;
  failed: number;
  skipped: number;
}

/** Per-job health snapshot from scheduler_run_log. */
export interface JobHealthRow {
  jobName: string;
  /** ISO timestamp of the last successful run; null = never succeeded. */
  lastSuccessAt: string | null;
  /** Age of the last successful run in seconds; null = never succeeded. */
  lastSuccessAgeSeconds: number | null;
  /** ISO timestamp of the newest run of any status; null = never ran. */
  lastRunAt: string | null;
  failures24h: number;
  runs24h: number;
}

/** Pending workflow events in one age bucket. */
export interface WorkflowBacklogRow {
  ageBucket: string;
  pendingCount: number;
}

/** Everything the digest + /health/report business section need in one object. */
export interface BusinessSnapshot {
  /** ISO weeks newest-first (index 0 = current week, 1 = last week). */
  weeklyNewPatients: WeeklyNewPatientsRow[];
  /** VN-local days newest-first, last 30 days (empty days omitted). */
  dailyMessages: DailyMessagesRow[];
  /** Per-job health, one row per job_name seen in scheduler_run_log. */
  jobHealth: JobHealthRow[];
  /** Pending-event backlog by age bucket. */
  backlog: WorkflowBacklogRow[];
  /** Sum of pendingCount across all backlog buckets. */
  backlogTotal: number;
}

// ── View DDL (keep identical to db/schema.sql §10d) ──────────────────────────

const VIEW_WEEKLY_NEW_PATIENTS = `
CREATE OR REPLACE VIEW v_weekly_new_patients AS
SELECT
  w.week_start::date                    AS week_start,
  to_char(w.week_start, 'IYYY-"W"IW')   AS iso_week,
  COUNT(c.id)::int                      AS new_patients
FROM generate_series(
       date_trunc('week', now()) - interval '11 weeks',
       date_trunc('week', now()),
       interval '1 week'
     ) AS w(week_start)
LEFT JOIN clients c
  ON date_trunc('week', c.created_at) = w.week_start
GROUP BY w.week_start
ORDER BY w.week_start DESC`;

const VIEW_DAILY_MESSAGES = `
CREATE OR REPLACE VIEW v_daily_messages AS
SELECT
  (COALESCE(executed_at, created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS day,
  COUNT(*) FILTER (WHERE status = 'done')::int    AS sent,
  COUNT(*) FILTER (WHERE status = 'failed')::int  AS failed,
  COUNT(*) FILTER (WHERE status = 'skipped')::int AS skipped
FROM patient_workflow_events
WHERE event_type IN ('prescription_delivery', 'return_reminder', 'post_checkup')
  AND COALESCE(executed_at, created_at) >= now() - interval '30 days'
GROUP BY 1
ORDER BY 1 DESC`;

const VIEW_JOB_HEALTH = `
CREATE OR REPLACE VIEW v_job_health AS
SELECT
  job_name,
  MAX(started_at)                    FILTER (WHERE ok)  AS last_success_at,
  EXTRACT(EPOCH FROM (now() - MAX(started_at) FILTER (WHERE ok)))::bigint
                                                        AS last_success_age_seconds,
  MAX(started_at)                                       AS last_run_at,
  COUNT(*) FILTER (WHERE NOT ok AND started_at > now() - interval '24 hours')::int AS failures_24h,
  COUNT(*) FILTER (WHERE started_at > now() - interval '24 hours')::int            AS runs_24h
FROM scheduler_run_log
GROUP BY job_name
ORDER BY job_name`;

const VIEW_WORKFLOW_BACKLOG = `
CREATE OR REPLACE VIEW v_workflow_backlog AS
SELECT age_bucket, COUNT(*)::int AS pending_count
FROM (
  SELECT
    CASE
      WHEN now() - COALESCE(scheduled_at, created_at) < interval '1 hour' THEN '0-1h'
      WHEN now() - COALESCE(scheduled_at, created_at) < interval '1 day'  THEN '1-24h'
      WHEN now() - COALESCE(scheduled_at, created_at) < interval '7 days' THEN '1-7d'
      ELSE '7d+'
    END AS age_bucket
  FROM patient_workflow_events
  WHERE status = 'pending'
) b
GROUP BY age_bucket`;

const METRIC_VIEWS: ReadonlyArray<readonly [string, string]> = [
  ["v_weekly_new_patients", VIEW_WEEKLY_NEW_PATIENTS],
  ["v_daily_messages", VIEW_DAILY_MESSAGES],
  ["v_job_health", VIEW_JOB_HEALTH],
  ["v_workflow_backlog", VIEW_WORKFLOW_BACKLOG],
];

/** True when a view/relation of that name already exists in schema public. */
async function viewExists(name: string): Promise<boolean> {
  const res = await query<{ reg: string | null }>(`SELECT to_regclass($1) AS reg`, [`public.${name}`]);
  return res.rows[0]?.reg !== null && res.rows[0]?.reg !== undefined;
}

/**
 * Idempotent, create-if-absent — mirrors ensureAlertStateTable / ensureOpsLogTable.
 * Safe on every boot, and callable from BOTH containers:
 *
 *   - The DB OWNER (backend-scheduler's clinic_user) actually creates the views on a
 *     fresh deploy — `make prod-deploy` restarts without running db:init.
 *   - The read-only api user (clinic_api) cannot run CREATE OR REPLACE VIEW (it isn't
 *     the owner), so we guard on existence first: once the owner has created a view,
 *     this is a clean no-op from the api — the same way CREATE TABLE IF NOT EXISTS
 *     no-ops for the reader on ops_log.
 *
 * Definition changes are re-applied by db:init (schema.sql runs CREATE OR REPLACE VIEW
 * as the owner) — same authoritative-apply path as every other schema change.
 */
export async function ensureMetricViews(): Promise<void> {
  for (const [name, ddl] of METRIC_VIEWS) {
    if (await viewExists(name)) continue; // already provisioned by the owner — no-op
    await query(ddl); // owner creates; reader only reaches here when genuinely missing
  }
}

// ── Collectors (one typed read per view) ─────────────────────────────────────

/** New-patient counts per ISO week, newest-first (12 rows, zero-filled). */
export async function getWeeklyNewPatients(): Promise<WeeklyNewPatientsRow[]> {
  const res = await query<{ week_start: string; iso_week: string; new_patients: number }>(
    `SELECT week_start::text AS week_start, iso_week, new_patients FROM v_weekly_new_patients`,
  );
  return res.rows.map((r) => ({
    weekStart: r.week_start,
    isoWeek: r.iso_week,
    newPatients: Number(r.new_patients),
  }));
}

/** Outbound patient-message outcomes per VN-local day, newest-first (≤30 rows). */
export async function getDailyMessages(): Promise<DailyMessagesRow[]> {
  const res = await query<{ day: string; sent: number; failed: number; skipped: number }>(
    `SELECT day::text AS day, sent, failed, skipped FROM v_daily_messages`,
  );
  return res.rows.map((r) => ({
    day: r.day,
    sent: Number(r.sent),
    failed: Number(r.failed),
    skipped: Number(r.skipped),
  }));
}

/** Per-job health, one row per job_name in scheduler_run_log. */
export async function getJobHealth(): Promise<JobHealthRow[]> {
  const res = await query<{
    job_name: string;
    last_success_at: Date | null;
    last_success_age_seconds: string | number | null;
    last_run_at: Date | null;
    failures_24h: number;
    runs_24h: number;
  }>(
    `SELECT job_name, last_success_at, last_success_age_seconds, last_run_at, failures_24h, runs_24h
       FROM v_job_health`,
  );
  return res.rows.map((r) => ({
    jobName: r.job_name,
    lastSuccessAt: r.last_success_at ? r.last_success_at.toISOString() : null,
    lastSuccessAgeSeconds:
      r.last_success_age_seconds !== null && r.last_success_age_seconds !== undefined
        ? Number(r.last_success_age_seconds)
        : null,
    lastRunAt: r.last_run_at ? r.last_run_at.toISOString() : null,
    failures24h: Number(r.failures_24h),
    runs24h: Number(r.runs_24h),
  }));
}

/** Pending-event backlog by age bucket. */
export async function getWorkflowBacklog(): Promise<WorkflowBacklogRow[]> {
  const res = await query<{ age_bucket: string; pending_count: number }>(
    `SELECT age_bucket, pending_count FROM v_workflow_backlog`,
  );
  return res.rows.map((r) => ({
    ageBucket: r.age_bucket,
    pendingCount: Number(r.pending_count),
  }));
}

// ── Snapshot (cached ~5 min) ─────────────────────────────────────────────────

const CACHE_TTL_MS = 5 * 60 * 1000;

/** Tiny in-module timestamp cache — the codebase has no shared cache primitive for
 *  the api process, and a fresh cross-request read here is cheap to memoise. */
let cache: { atMs: number; data: BusinessSnapshot } | null = null;

/**
 * Assemble the business snapshot from all four views. Every collector is isolated
 * with .catch(fallback) so a single failing/absent view degrades to an empty slice
 * rather than aborting the whole snapshot. Cached for ~5 min; pass
 * `{ force: true }` to bypass the cache (the daily digest does, for fresh numbers).
 */
export async function getBusinessSnapshot(opts: { force?: boolean } = {}): Promise<BusinessSnapshot> {
  const now = Date.now();
  if (!opts.force && cache && now - cache.atMs < CACHE_TTL_MS) {
    return cache.data;
  }

  const [weeklyNewPatients, dailyMessages, jobHealth, backlog] = await Promise.all([
    getWeeklyNewPatients().catch((): WeeklyNewPatientsRow[] => []),
    getDailyMessages().catch((): DailyMessagesRow[] => []),
    getJobHealth().catch((): JobHealthRow[] => []),
    getWorkflowBacklog().catch((): WorkflowBacklogRow[] => []),
  ]);

  const backlogTotal = backlog.reduce((sum, b) => sum + b.pendingCount, 0);
  const data: BusinessSnapshot = { weeklyNewPatients, dailyMessages, jobHealth, backlog, backlogTotal };
  cache = { atMs: now, data };
  return data;
}

/** Test-only: drop the in-module cache so a test can observe a fresh read. */
export function clearBusinessSnapshotCache(): void {
  cache = null;
}
