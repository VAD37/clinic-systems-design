/**
 * scripts/run-health-report.ts — Run the health report once and exit.
 *
 *   npm run healthcheck:once                 # print board; email only if something is down
 *   npm run healthcheck:once -- --force-email # also email even when healthy (smoke test)
 *
 * In production: `docker exec clinic_backend_api node dist/scripts/run-health-report.js`
 * (see `make prod-healthcheck-now`).
 */

import { runHealthReportJob } from "../services/healthcheck/run";
import { logger } from "../shared/logger";
import { closePool } from "../db/client";

async function main(): Promise<void> {
  const forceEmail = process.argv.includes("--force-email");
  const report = await runHealthReportJob({ forceEmail });

  // Human-readable board to stdout (the JSON is also returned for piping).
  for (const c of report.checks) {
    console.log(`[${c.severity.toUpperCase().padEnd(4)}] ${c.name} — ${c.detail}`);
  }
  console.log(`\nhealthy=${report.healthy} alerts=${report.alerts.length}`);

  await closePool();
  process.exit(report.healthy ? 0 : 1);
}

main().catch((err: unknown) => {
  logger.error("healthcheck", "run-health-report failed", { err: String(err) });
  process.exit(2);
});
