/**
 * run-scheduler-lock-test.ts — Unit tests for scheduler heavy/light lock behavior.
 *
 * Zero dependencies: no DB, no env file, no browser.
 * Run: npm run test:scheduler:lock
 */

import {
  createSchedulerLockState,
  forceAcquireCrawlerJob,
  releaseJob,
  tryAcquireCrawlerJob,
  tryAcquireJob,
} from "../lock";
import type { JobName } from "../../../shared/schema";

let passed = 0;
let failed = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  PASS ✓  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL ✗  ${label}`);
    console.log(`          expected: ${JSON.stringify(expected)}`);
    console.log(`          actual:   ${JSON.stringify(actual)}`);
    failed++;
  }
}

function runningJobs(state: ReturnType<typeof createSchedulerLockState>): JobName[] {
  return Array.from(state.runningJobs.values());
}

console.log("\ntryAcquireJob");
{
  const state = createSchedulerLockState();
  check("first regular job acquires", tryAcquireJob(state, "cron-reminder-check"), true);
  check("same regular job cannot reacquire while running", tryAcquireJob(state, "cron-reminder-check"), false);
  check("regular job does not mark crawler lock", state.activeCrawlerJob, null);
}

console.log("\ntryAcquireCrawlerJob");
{
  const state = createSchedulerLockState();
  check(
    "heavy crawler job acquires when idle",
    tryAcquireCrawlerJob(state, "cron-sync-patients"),
    { acquired: true, activeCrawlerJob: "cron-sync-patients" },
  );
  check(
    "light crawler job is blocked while heavy crawler job runs",
    tryAcquireCrawlerJob(state, "cron-incremental-prescription-refresh"),
    { acquired: false, activeCrawlerJob: "cron-sync-patients" },
  );
  check("crawler lock tracks the active job", state.activeCrawlerJob, "cron-sync-patients");
}

console.log("\nreleaseJob");
{
  const state = createSchedulerLockState();
  forceAcquireCrawlerJob(state, "cron-sync-patients");
  releaseJob(state, "cron-sync-patients");
  check("releasing crawler job clears active lock", state.activeCrawlerJob, null);
  check("releasing crawler job removes it from running set", runningJobs(state), []);
  check(
    "light crawler job acquires after heavy release",
    tryAcquireCrawlerJob(state, "cron-incremental-prescription-refresh"),
    { acquired: true, activeCrawlerJob: "cron-incremental-prescription-refresh" },
  );
}

console.log("\nregular and crawler coexistence");
{
  const state = createSchedulerLockState();
  check("regular job can run while no crawler is active", tryAcquireJob(state, "cron-admin-digest"), true);
  check(
    "crawler job still acquires with unrelated regular job running",
    tryAcquireCrawlerJob(state, "cron-sync-patients"),
    { acquired: true, activeCrawlerJob: "cron-sync-patients" },
  );
  check("running set includes both regular and crawler jobs", runningJobs(state), [
    "cron-admin-digest",
    "cron-sync-patients",
  ]);
}

if (failed > 0) {
  console.error(`\nFAIL: ${failed} scheduler lock test(s) failed`);
  process.exit(1);
}

console.log(`\nPASS: ${passed} scheduler lock test(s) passed`);