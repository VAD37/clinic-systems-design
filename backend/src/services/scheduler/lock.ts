import type { JobName } from "../../shared/schema";

export type SchedulerLockState = {
  runningJobs: Set<JobName>;
  activeCrawlerJob: JobName | null;
};

export function createSchedulerLockState(): SchedulerLockState {
  return {
    runningJobs: new Set<JobName>(),
    activeCrawlerJob: null,
  };
}

export function tryAcquireJob(
  state: SchedulerLockState,
  jobName: JobName,
): boolean {
  if (state.runningJobs.has(jobName)) {
    return false;
  }

  state.runningJobs.add(jobName);
  return true;
}

export function tryAcquireCrawlerJob(
  state: SchedulerLockState,
  jobName: JobName,
): { acquired: boolean; activeCrawlerJob: JobName | null } {
  if (state.runningJobs.has(jobName)) {
    return {
      acquired: false,
      activeCrawlerJob: state.activeCrawlerJob,
    };
  }

  if (state.activeCrawlerJob) {
    return {
      acquired: false,
      activeCrawlerJob: state.activeCrawlerJob,
    };
  }

  state.runningJobs.add(jobName);
  state.activeCrawlerJob = jobName;
  return {
    acquired: true,
    activeCrawlerJob: state.activeCrawlerJob,
  };
}

export function forceAcquireCrawlerJob(
  state: SchedulerLockState,
  jobName: JobName,
): void {
  state.runningJobs.add(jobName);
  state.activeCrawlerJob = jobName;
}

export function releaseJob(
  state: SchedulerLockState,
  jobName: JobName,
): void {
  state.runningJobs.delete(jobName);
  if (state.activeCrawlerJob === jobName) {
    state.activeCrawlerJob = null;
  }
}