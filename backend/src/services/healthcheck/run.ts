/**
 * services/healthcheck/run.ts — Orchestrates one health check.
 *
 *   getHealthReportSnapshot() — collect + classify only. Backs GET /health/report.
 *   runHealthReportJob()      — snapshot + email-on-serious + dead-man's-switch ping.
 *                               Backs the daily 07:00 VN cron and the --once script.
 *
 * Shared so the endpoint and the job can never drift apart.
 */

import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import { collectHealthInput, type ProbeTargets } from "./probes";
import { buildHealthReport, shouldAlert, DEFAULT_THRESHOLDS, type HealthReport, type HealthThresholds } from "./report";
import { renderAlertEmail } from "./render";
import { sendAlertEmail, pingHealthchecks } from "./notify";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Defaults, with only the operator-tunable knobs overridden from env (config). */
function thresholds(): HealthThresholds {
  return {
    ...DEFAULT_THRESHOLDS,
    notifySilenceDownMs: config.healthcheck.notifySilenceDays * DAY_MS,
  };
}

function probeTargets(): ProbeTargets {
  return {
    schedulerHealthUrl: config.healthcheck.schedulerHealthUrl,
    minioHealthUrl: config.healthcheck.minioHealthUrl,
    nocodbHealthUrl: config.healthcheck.nocodbHealthUrl,
    apiHealthUrl: `http://localhost:${config.app.port}/health`, // self
    redisUrl: config.redis.url,
  };
}

/** Collect + classify the current health snapshot. Used by GET /health/report. */
export async function getHealthReportSnapshot(): Promise<HealthReport> {
  const input = await collectHealthInput(probeTargets());
  return buildHealthReport(input, thresholds());
}

/**
 * Full daily run: snapshot, email if anything is `down` (or forceEmail), then
 * ping the dead-man's-switch regardless so a healthy run still proves the monitor
 * is alive. Never throws — a delivery failure must not crash the api process.
 */
export async function runHealthReportJob(opts: { forceEmail?: boolean } = {}): Promise<HealthReport> {
  const input = await collectHealthInput(probeTargets());
  const report = buildHealthReport(input, thresholds());
  const checkedAt = new Date(input.nowMs);

  if (shouldAlert(report) || opts.forceEmail) {
    try {
      await sendAlertEmail(renderAlertEmail(report, checkedAt));
    } catch (err) {
      logger.error("healthcheck", "failed to send alert email", { err: String(err) });
    }
  }

  await pingHealthchecks();

  logger.info("healthcheck", "health report complete", {
    healthy: report.healthy,
    alerts: report.alerts.length,
    detail: report.alerts,
  });
  return report;
}
