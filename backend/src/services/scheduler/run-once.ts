import { runService } from "../../shared/runner";
import { logger } from "../../shared/logger";
import { runPatientMismatchRefresh } from "./patient-mismatch-refresh";
import { runIncrementalPrescriptionRefresh } from "./incremental-prescription-refresh";
import { runPendingAppointmentReminders, runPendingPostCheckups } from "../workflows/run-workflow";
import { syncClientsFromVietmis } from "../db-sync/clients";
import { runDailyMaintenance } from "./daily-maintenance";
import { getBrowserContext, closeBrowser } from "../vietmis-crawler/browser";
import { getLoggedInPage } from "../vietmis-crawler/auth";

const SVC = "cron-run-once";

const JOBS = [
  "sync-patients",
  "daily-maintenance",
  "incremental-prescription-refresh",
  "reminder-check",
  "post-exam-check",
  "admin-digest",
] as const;

type RunOnceJob = typeof JOBS[number];

function parseJob(): RunOnceJob | null {
  const arg = process.argv.find((item) => item.startsWith("--job="));
  const value = arg?.slice("--job=".length);
  if (!value) {
    return null;
  }

  if (JOBS.includes(value as RunOnceJob)) {
    return value as RunOnceJob;
  }

  return null;
}

function usage(): void {
  console.error("Usage: npm run scheduler:once -- --job=<name>");
  console.error(`Jobs: ${JOBS.join(", ")}`);
}

async function runSyncPatients(): Promise<void> {
  const refreshResult = await runPatientMismatchRefresh();
  logger.info(SVC, "sync-patients mismatch refresh complete", refreshResult);

  const syncResult = await syncClientsFromVietmis();
  logger.info(SVC, "sync-patients client sync complete", syncResult);
}

async function runDailyMaintenanceOnce(): Promise<void> {
  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);

  try {
    const result = await runDailyMaintenance(page, context);
    logger.info(SVC, "daily-maintenance complete", result);
  } finally {
    await closeBrowser();
  }
}

async function runJob(job: RunOnceJob): Promise<void> {
  switch (job) {
    case "sync-patients":
      await runSyncPatients();
      return;
    case "daily-maintenance":
      await runDailyMaintenanceOnce();
      return;
    case "incremental-prescription-refresh":
      logger.info(SVC, "Running incremental-prescription-refresh once");
      logger.info(SVC, "incremental-prescription-refresh complete", await runIncrementalPrescriptionRefresh());
      return;
    case "reminder-check":
      logger.info(SVC, "Running reminder-check once");
      logger.info(SVC, "reminder-check complete", await runPendingAppointmentReminders());
      return;
    case "post-exam-check":
      logger.info(SVC, "Running post-exam-check once");
      logger.info(SVC, "post-exam-check complete", await runPendingPostCheckups({ enabled: true }));
      return;
    case "admin-digest":
      logger.info(SVC, "admin-digest: stub — not yet implemented");
      return;
  }
}

async function main(): Promise<void> {
  const job = parseJob();
  if (!job) {
    usage();
    process.exit(1);
  }

  const result = await runService(`cron-once:${job}`, () => runJob(job));
  if (!result.ok) {
    process.exit(1);
  }
}

main().catch((err) => {
  logger.error(SVC, "run-once crashed", { err: String(err) });
  process.exit(1);
});