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
import {
  buildHealthReport,
  DEFAULT_THRESHOLDS,
  type HealthCheck,
  type HealthReport,
  type HealthThresholds,
} from "./report";
import { renderAlertEmail, renderBusinessDigest } from "./render";
import { sendAlertEmail, pingHealthchecks } from "./notify";
import { reconcileAlerts } from "./alert-state";
import { ensureMetricViews, getBusinessSnapshot, type BusinessSnapshot } from "./metrics";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Defaults, with only the operator-tunable knobs overridden from env (config). */
function thresholds(): HealthThresholds {
  return {
    ...DEFAULT_THRESHOLDS,
    notifySilenceDownMs: config.healthcheck.notifySilenceDays * DAY_MS,
    prescriptionSilenceDownMs: config.healthcheck.prescriptionSilenceHours * HOUR_MS,
    outboxDeadLetterDown: config.healthcheck.outboxDeadLetterDown,
  };
}

function probeTargets(): ProbeTargets {
  return {
    schedulerHealthUrl: config.healthcheck.schedulerHealthUrl,
    minioHealthUrl: config.healthcheck.minioHealthUrl,
    nocodbHealthUrl: config.healthcheck.nocodbHealthUrl,
    apiHealthUrl: `http://localhost:${config.app.port}/health`, // self
    redisUrl: config.redis.url,
    diskPath: config.healthcheck.diskPath,
  };
}

/** Collect + classify the current health snapshot. Used by GET /health/report. */
export async function getHealthReportSnapshot(): Promise<HealthReport> {
  const input = await collectHealthInput(probeTargets());
  return buildHealthReport(input, thresholds());
}

/**
 * One health run (now every ~15 min, not daily): snapshot, then dedup through
 * alert_state so an ongoing incident emails on transition + at most once per
 * `alertRepeatHours`, plus a one-shot recovery notice when a check heals. Pings
 * the dead-man's-switch on every run regardless. Never throws — each step
 * (reconcile / email / ping) is isolated so one failure can't crash the api
 * process or block the others.
 */
export async function runHealthReportJob(opts: { forceEmail?: boolean } = {}): Promise<HealthReport> {
  const input = await collectHealthInput(probeTargets());
  const report = buildHealthReport(input, thresholds());
  const checkedAt = new Date(input.nowMs);
  const repeatMs = config.healthcheck.alertRepeatHours * 3_600_000;

  // Dedup/recovery. Isolated: if the state store hiccups (e.g. DB blip), fail
  // OPEN — alert on the raw down set rather than going silent on a real issue.
  let toAlert: HealthCheck[] = [];
  let recovered: string[] = [];
  try {
    const decision = await reconcileAlerts(report, input.nowMs, repeatMs);
    toAlert = decision.toAlert;
    recovered = decision.recovered;
  } catch (err) {
    logger.error("healthcheck", "alert-state reconcile failed — alerting on raw down set", { err: String(err) });
    toAlert = report.checks.filter((c) => c.severity === "down");
  }

  if (toAlert.length > 0 || recovered.length > 0 || opts.forceEmail) {
    try {
      await sendAlertEmail(
        renderAlertEmail(report, checkedAt, { alerts: toAlert.map((c) => c.detail), recovered }),
      );
    } catch (err) {
      logger.error("healthcheck", "failed to send alert email", { err: String(err) });
    }
  }

  await pingHealthchecks();

  logger.info("healthcheck", "health report complete", {
    healthy: report.healthy,
    down: report.alerts.length,
    emailed: toAlert.length,
    recovered: recovered.length,
    detail: report.alerts,
  });
  return report;
}

/**
 * Read the business snapshot for GET /health/report. Thin re-export so the api
 * endpoint doesn't reach into metrics.ts directly (keeps run.ts the single
 * healthcheck facade). Cached ~5 min inside getBusinessSnapshot.
 */
export async function getBusinessReport(): Promise<BusinessSnapshot> {
  return getBusinessSnapshot();
}

/**
 * Daily business digest (07:00 VN) — the informational counterpart to the critical
 * alert loop. Separate subject + render path (renderBusinessDigest); the alert
 * email stays lean and alarm-only. Ensures the metric views exist (cheap self-heal,
 * make prod-deploy skips db:init), reads a FRESH snapshot (bypasses the 5-min
 * cache), renders, and emails. Best-effort — never throws past the caller.
 */
export async function runDailyDigestJob(): Promise<void> {
  try {
    await ensureMetricViews();
  } catch (err) {
    logger.warn("healthcheck", "ensureMetricViews failed before digest — views may be stale", { err: String(err) });
  }

  const snapshot = await getBusinessSnapshot({ force: true });
  const email = renderBusinessDigest(snapshot, new Date());

  try {
    await sendAlertEmail(email);
  } catch (err) {
    logger.error("healthcheck", "failed to send business digest email", { err: String(err) });
  }

  logger.info("healthcheck", "business digest complete", {
    thisWeekNewPatients: snapshot.weeklyNewPatients[0]?.newPatients ?? 0,
    backlogTotal: snapshot.backlogTotal,
    jobs: snapshot.jobHealth.length,
  });
}
