/**
 * services/scheduler/crawler-guard.ts — Wall-clock guard for crawler jobs.
 *
 * Runs a crawler job body under a timeout and ALWAYS attempts to tear the
 * browser down afterward (itself bounded). This guarantees the returned promise
 * settles within `timeoutMs`, so the caller's lock-release `.finally()` runs —
 * a hung Playwright call can never pin the in-memory crawler lock again (the bug
 * that broke notifications for 33 days).
 *
 * Dependencies are injected so this stays a pure, unit-testable unit; the
 * scheduler supplies the real `closeBrowser`, per-job timeout, and logger.
 */
import { withTimeout } from "../../shared/timeout";

export interface CrawlerGuardDeps {
  /** Max wall-clock time for the job body before it is force-failed. */
  timeoutMs: number;
  /** Max time to wait for the post-job browser teardown. */
  closeTimeoutMs: number;
  /** Tear down the Playwright browser singleton. */
  closeBrowser: () => Promise<void>;
  /** Called when teardown fails/times out — log it; never rethrow. */
  onCloseError: (err: unknown) => void;
}

export async function runCrawlerGuarded(
  label: string,
  fn: () => Promise<void>,
  deps: CrawlerGuardDeps,
): Promise<void> {
  try {
    await withTimeout(label, deps.timeoutMs, fn);
  } finally {
    // On timeout the underlying op is still pending and Chromium may be wedged —
    // force teardown so the next run gets a fresh browser. Bounded + swallowed
    // so a hung close can't wedge the guard; the lock is already releasing.
    await withTimeout(`${label}:closeBrowser`, deps.closeTimeoutMs, deps.closeBrowser).catch(
      deps.onCloseError,
    );
  }
}
