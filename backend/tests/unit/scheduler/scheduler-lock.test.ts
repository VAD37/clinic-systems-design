import { describe, test, expect } from "vitest";
import {
  createSchedulerLockState,
  forceAcquireCrawlerJob,
  releaseJob,
  tryAcquireCrawlerJob,
  tryAcquireJob,
} from "../../../src/services/scheduler/lock";
import type { JobName } from "../../../src/shared/schema";

function runningJobs(state: ReturnType<typeof createSchedulerLockState>): JobName[] {
  return Array.from(state.runningJobs.values());
}

describe("tryAcquireJob", () => {
  test("first regular job acquires", () => {
    const state = createSchedulerLockState();
    expect(tryAcquireJob(state, "cron-reminder-check")).toBe(true);
  });

  test("same regular job cannot reacquire while running", () => {
    const state = createSchedulerLockState();
    tryAcquireJob(state, "cron-reminder-check");
    expect(tryAcquireJob(state, "cron-reminder-check")).toBe(false);
  });

  test("regular job does not mark crawler lock", () => {
    const state = createSchedulerLockState();
    tryAcquireJob(state, "cron-reminder-check");
    expect(state.activeCrawlerJob).toBeNull();
  });
});

describe("tryAcquireCrawlerJob", () => {
  test("heavy crawler job acquires when idle", () => {
    const state = createSchedulerLockState();
    expect(tryAcquireCrawlerJob(state, "cron-sync-patients")).toEqual({
      acquired: true,
      activeCrawlerJob: "cron-sync-patients",
    });
  });

  test("light crawler job is blocked while heavy crawler job runs", () => {
    const state = createSchedulerLockState();
    tryAcquireCrawlerJob(state, "cron-sync-patients");
    expect(tryAcquireCrawlerJob(state, "cron-incremental-prescription-refresh")).toEqual({
      acquired: false,
      activeCrawlerJob: "cron-sync-patients",
    });
  });

  test("crawler lock tracks the active job", () => {
    const state = createSchedulerLockState();
    tryAcquireCrawlerJob(state, "cron-sync-patients");
    expect(state.activeCrawlerJob).toBe("cron-sync-patients");
  });
});

describe("releaseJob", () => {
  test("releasing crawler job clears active lock", () => {
    const state = createSchedulerLockState();
    forceAcquireCrawlerJob(state, "cron-sync-patients");
    releaseJob(state, "cron-sync-patients");
    expect(state.activeCrawlerJob).toBeNull();
  });

  test("releasing crawler job removes it from running set", () => {
    const state = createSchedulerLockState();
    forceAcquireCrawlerJob(state, "cron-sync-patients");
    releaseJob(state, "cron-sync-patients");
    expect(runningJobs(state)).toEqual([]);
  });

  test("light crawler job acquires after heavy release", () => {
    const state = createSchedulerLockState();
    forceAcquireCrawlerJob(state, "cron-sync-patients");
    releaseJob(state, "cron-sync-patients");
    expect(tryAcquireCrawlerJob(state, "cron-incremental-prescription-refresh")).toEqual({
      acquired: true,
      activeCrawlerJob: "cron-incremental-prescription-refresh",
    });
  });
});

describe("regular and crawler coexistence", () => {
  test("regular job can run while no crawler is active", () => {
    const state = createSchedulerLockState();
    expect(tryAcquireJob(state, "cron-admin-digest")).toBe(true);
  });

  test("crawler job still acquires with unrelated regular job running", () => {
    const state = createSchedulerLockState();
    tryAcquireJob(state, "cron-admin-digest");
    expect(tryAcquireCrawlerJob(state, "cron-sync-patients")).toEqual({
      acquired: true,
      activeCrawlerJob: "cron-sync-patients",
    });
  });

  test("running set includes both regular and crawler jobs", () => {
    const state = createSchedulerLockState();
    tryAcquireJob(state, "cron-admin-digest");
    tryAcquireCrawlerJob(state, "cron-sync-patients");
    expect(runningJobs(state)).toEqual(["cron-admin-digest", "cron-sync-patients"]);
  });
});
