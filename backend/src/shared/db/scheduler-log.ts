/**
 * shared/db/scheduler-log.ts — Read/write helpers for the scheduler_run_log table.
 *
 * Used by services/scheduler/scheduler.ts to:
 *  - Persist each job run result (insertSchedulerRun)
 *  - Query the last run time for a single job (getLastJobRun)
 *  - Find jobs that haven't run recently (getStaleJobs) — drives startup recovery
 */

import { query }                         from "../../db/client";
import type { JobName, SchedulerRunLog, SchedulerRunLogInsert } from "../schema";

// ── Write ─────────────────────────────────────────────────────────────────────

export async function insertSchedulerRun(params: SchedulerRunLogInsert): Promise<void> {
  await query(
    `INSERT INTO scheduler_run_log
       (job_name, started_at, finished_at, ok, duration_ms, summary, error_msg)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      params.job_name,
      params.started_at,
      params.finished_at,
      params.ok,
      params.duration_ms,
      params.summary !== null ? JSON.stringify(params.summary) : null,
      params.error_msg ?? null,
    ],
  );
}

// ── Read ──────────────────────────────────────────────────────────────────────

type RawRow = {
  id:          string; // BIGSERIAL → JS string
  job_name:    string;
  started_at:  Date;
  finished_at: Date;
  ok:          boolean;
  duration_ms: number;
  summary:     Record<string, unknown> | null;
  error_msg:   string | null;
};

function rowToLog(row: RawRow): SchedulerRunLog {
  return {
    id:          Number(row.id),
    job_name:    row.job_name as JobName,
    started_at:  row.started_at,
    finished_at: row.finished_at,
    ok:          row.ok,
    duration_ms: Number(row.duration_ms),
    summary:     row.summary,
    error_msg:   row.error_msg,
  };
}

/** Return the most recent log row for the given job, or null if it has never run. */
export async function getLastJobRun(jobName: JobName): Promise<SchedulerRunLog | null> {
  const res = await query<RawRow>(
    `SELECT id, job_name, started_at, finished_at, ok, duration_ms, summary, error_msg
       FROM scheduler_run_log
      WHERE job_name = $1
      ORDER BY started_at DESC
      LIMIT 1`,
    [jobName],
  );
  const row = res.rows[0];
  return row ? rowToLog(row) : null;
}

/**
 * Return the most recent *successful* (ok = true) log row for the job, or null if
 * it has never succeeded. Unlike getLastJobRun, a stream of recent failures does
 * NOT hide the last good run — this is what the healthcheck keys the crawler
 * freshness check off, so a job that runs every tick but fails every time can't
 * masquerade as healthy (the 29-day headed-browser outage).
 */
export async function getLastSuccessfulJobRun(jobName: JobName): Promise<SchedulerRunLog | null> {
  const res = await query<RawRow>(
    `SELECT id, job_name, started_at, finished_at, ok, duration_ms, summary, error_msg
       FROM scheduler_run_log
      WHERE job_name = $1
        AND ok = true
      ORDER BY started_at DESC
      LIMIT 1`,
    [jobName],
  );
  const row = res.rows[0];
  return row ? rowToLog(row) : null;
}

/**
 * Return job names whose last successful run started more than `threshold_ms` ago,
 * or which have never run at all.
 *
 * Only jobs listed in `thresholds` are checked.
 * Only the most recent `ok = true` run per job is considered — a repeated failure
 * does not hide a valid previous success.
 */
export async function getStaleJobs(
  thresholds: Partial<Record<JobName, number>>,
): Promise<JobName[]> {
  const jobNames = Object.keys(thresholds) as JobName[];
  if (jobNames.length === 0) return [];

  // Fetch the last successful run per job in one query
  const res = await query<{ job_name: string; last_ok_at: Date | null }>(
    `SELECT job_name, MAX(started_at) AS last_ok_at
       FROM scheduler_run_log
      WHERE job_name = ANY($1)
        AND ok = true
      GROUP BY job_name`,
    [jobNames],
  );

  const lastOkByJob = new Map<string, Date>();
  for (const row of res.rows) {
    lastOkByJob.set(row.job_name, row.last_ok_at!);
  }

  const now = Date.now();
  return jobNames.filter((name) => {
    const threshold = thresholds[name];
    if (threshold === undefined) return false;
    const lastOk = lastOkByJob.get(name);
    if (!lastOk) return true; // never ran — treat as stale
    return now - lastOk.getTime() > threshold;
  });
}
