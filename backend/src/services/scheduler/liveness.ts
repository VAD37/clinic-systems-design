/**
 * services/scheduler/liveness.ts — Pure decision logic for the scheduler
 * Docker healthcheck (`GET /health/liveness`).
 *
 * Two independent reasons to report UNHEALTHY (→ autoheal restarts the
 * container):
 *
 *   1. WEDGE — the every-5-min incremental prescription refresh has not had a
 *      successful run within the staleness window. This is the backstop for a
 *      crawler hang that the in-process per-job timeout somehow failed to clear
 *      (e.g. a Chromium wedge so bad that even closeBrowser() hangs — the exact
 *      state that pinned the lock for 33 days and broke `docker exec`).
 *
 *   2. DAILY RESTART — a hygiene reset during the configured VN hour. Gated on
 *      `uptimeMs > minUptimeMsForDailyRestart` so it is SELF-THROTTLING: after a
 *      restart, uptime resets below the floor, so the container reports healthy
 *      for the rest of the window and is never restarted twice in one night.
 *
 * Keep this pure — the endpoint supplies the live values (uptime, VN hour,
 * staleness from scheduler_run_log) so this stays unit-testable.
 */

export interface LivenessInput {
  /** True when the last *successful* incremental refresh is older than the staleness window. */
  refreshStale: boolean;
  /** Process uptime in ms (process.uptime() * 1000). */
  uptimeMs: number;
  /** Current hour in Vietnam local time (0-23). */
  vnHour: number;
  /** VN hour at which to perform the daily hygiene restart. */
  dailyRestartHour: number;
  /** Don't trigger the daily restart unless the process has been up at least this long. */
  minUptimeMsForDailyRestart: number;
}

export interface LivenessResult {
  healthy: boolean;
  reason: string;
}

/**
 * Wedge detection: the crawler is wedged only when no incremental refresh has
 * even COMPLETED within the window. A hung run never settles, so it never writes
 * a scheduler_run_log row — that's the true "wedged" signal. A run that
 * completes-but-fails DOES write a row, so it is NOT wedged (a restart wouldn't
 * fix a failing-but-running crawler, and restarting on it would loop). The
 * caller passes the most recent run's start time regardless of ok.
 */
export function isRefreshWedged(
  lastRunStartedAtMs: number | null,
  nowMs: number,
  windowMs: number,
): boolean {
  if (lastRunStartedAtMs === null) return false; // no history — boot is covered by start_period
  return nowMs - lastRunStartedAtMs > windowMs;
}

export function evaluateSchedulerLiveness(input: LivenessInput): LivenessResult {
  // Wedge detection takes priority — it's the failure we actually fear.
  if (input.refreshStale) {
    return { healthy: false, reason: "incremental-refresh stale — crawler likely wedged" };
  }

  if (
    input.vnHour === input.dailyRestartHour &&
    input.uptimeMs > input.minUptimeMsForDailyRestart
  ) {
    return { healthy: false, reason: "daily hygiene restart window" };
  }

  return { healthy: true, reason: "ok" };
}
