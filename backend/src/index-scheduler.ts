import express, { Request, Response } from "express";
import { startCronScheduler } from "./services/scheduler/scheduler";
import { config } from "./shared/config";
import { getTokenExpiry, refreshTokens } from "./shared/zalo/auth";
import { insertSchedulerRun, getLastJobRun } from "./shared/db/scheduler-log";
import { evaluateSchedulerLiveness, isRefreshWedged } from "./services/scheduler/liveness";
import { ensureBucket } from "./services/db-sync/minio";
import { logger, setDbLogger } from "./shared/logger";
import { ensureOpsLogTable, grantOpsLogSink, insertOpsLog } from "./shared/db/ops-log";
import { ensureMetricViews } from "./services/healthcheck/metrics";
import { ensureAlertStateTable, grantAlertStateSink } from "./services/healthcheck/alert-state";
import { ensureOutboxTable, grantOutboxSink } from "./shared/db/outbox";
import { ensureReconcileWatermarkTable } from "./shared/db/workflow-state";
import { ensureZaloMessagesDedupKey } from "./shared/zalo/send";

const app = express();
const port = config.app.port;

app.use(express.json());

app.get("/health", (_req: Request, res: Response) => {
  // uptimeSeconds lets the api's daily health report detect a stuck nightly
  // reset: under normal operation the liveness→autoheal chain restarts this
  // process every midnight VN, so uptime should never exceed ~24h.
  res.json({ status: "ok", mode: "scheduler", uptimeSeconds: Math.floor(process.uptime()) });
});

// Freshness probe for external uptime monitors (e.g. Uptime Kuma).
// Returns 503 when the Zalo token is within 2h of expiry or already expired,
// so the monitor can page before service breaks. Response body carries the
// ISO expiry and seconds remaining for dashboard display.
const TOKEN_ALERT_THRESHOLD_MS = 2 * 60 * 60 * 1000;

app.get("/health/zalo-token", async (_req: Request, res: Response) => {
  const expiresAt = await getTokenExpiry();
  if (!expiresAt) {
    res.status(503).json({ ok: false, error: "No token file" });
    return;
  }
  const remainingMs = expiresAt.getTime() - Date.now();
  const healthy = remainingMs > TOKEN_ALERT_THRESHOLD_MS;
  res.status(healthy ? 200 : 503).json({
    ok: healthy,
    expiresAt: expiresAt.toISOString(),
    remainingSeconds: Math.floor(remainingMs / 1000),
  });
});

// Liveness probe for the Docker healthcheck + autoheal backstop. Returns 503
// (→ autoheal restarts the container) when the every-5-min incremental refresh
// has gone stale (crawler wedged beyond what the in-process timeout cleared) OR
// during the nightly hygiene-restart window. Decision logic + rationale live in
// services/scheduler/liveness.ts.
const REFRESH_STALE_MS                = 45 * 60 * 1000;       // > worst-case nightly-maintenance lock gap
const DAILY_RESTART_VN_HOUR           = 0;                    // 00:00 Vietnam time
const MIN_UPTIME_FOR_DAILY_RESTART_MS = 12 * 60 * 60 * 1000; // self-throttle: skip if recently restarted

app.get("/health/liveness", async (_req: Request, res: Response) => {
  let refreshStale = false;
  try {
    // Use the most recent run REGARDLESS of ok: a hang records nothing (wedged),
    // whereas a complete-but-failed run records a row (not wedged — a restart
    // won't fix it and would loop).
    const lastRun = await getLastJobRun("cron-incremental-prescription-refresh");
    refreshStale = isRefreshWedged(lastRun?.started_at.getTime() ?? null, Date.now(), REFRESH_STALE_MS);
  } catch (err) {
    // A DB hiccup must not trigger a restart loop — assume fresh and move on.
    logger.warn("scheduler", "liveness staleness query failed; assuming fresh", { err: String(err) });
  }

  const vnHour = new Date(Date.now() + 7 * 3_600_000).getUTCHours();
  const result = evaluateSchedulerLiveness({
    refreshStale,
    uptimeMs:                   process.uptime() * 1000,
    vnHour,
    dailyRestartHour:           DAILY_RESTART_VN_HOUR,
    minUptimeMsForDailyRestart: MIN_UPTIME_FOR_DAILY_RESTART_MS,
  });

  res.status(result.healthy ? 200 : 503).json(result);
});

app.listen(port, () => {
  console.log(`Scheduler service running on port ${port}`);
});

(async () => {
  // Startup init — wire the warn/error severity sink to ops_log FIRST, so any
  // failure logged during the rest of boot (MinIO, token refresh) is captured.
  // Self-creates the table (make prod-deploy restarts without db:init); a failure
  // here just leaves the DB sink off — file/console logging is unaffected.
  try {
    await ensureOpsLogTable();
    setDbLogger(insertOpsLog);
    logger.info("scheduler", "ops_log severity sink wired");
  } catch (err) {
    logger.warn("scheduler", "ops_log ensure failed — severity DB sink disabled", { err: String(err) });
  }

  // Owner-side heal of the ops_log INSERT grant for backend-api (clinic_api). The table
  // self-heals above, but the grant only landed at db:init — which `make prod-deploy`
  // skips — so re-apply it here every boot. Runs as the DB owner (clinic_user); no-op
  // when clinic_api is absent (dev). Non-fatal; the api sink degrades if it can't grant.
  try {
    await grantOpsLogSink();
  } catch (err) {
    logger.warn("scheduler", "ops_log grant heal failed — api severity sink may stay denied", { err: String(err) });
  }

  // Owner-side provision + grant heal for the health alert_state dedup table. backend-api
  // (clinic_api, USAGE-but-no-CREATE) reconciles this table every ~15 min but can neither
  // CREATE it nor was reliably GRANTed write on it — a redeploy skips db:init, so without
  // this the reconcile throws and alerting falls to fail-open (spam). The scheduler runs as
  // the DB owner (clinic_user): create if absent, then re-apply the idempotent grant. No-op
  // when clinic_api is absent (dev). Non-fatal — a failure only leaves dedup as-was.
  try {
    await ensureAlertStateTable();
    await grantAlertStateSink();
    logger.info("scheduler", "alert_state table + clinic_api grant ensured");
  } catch (err) {
    logger.warn("scheduler", "alert_state ensure/grant failed — health alert dedup may stay degraded", { err: String(err) });
  }

  // Startup init — create the Phase E monitor SQL views. The scheduler runs as the
  // DB OWNER (clinic_user), so THIS is the container that actually provisions them
  // (backend-api's clinic_api is read-only and only reads them). Idempotent +
  // create-if-absent; make prod-deploy restarts without db:init. Non-fatal.
  try {
    await ensureMetricViews();
    logger.info("scheduler", "monitor metric views ensured");
  } catch (err) {
    logger.warn("scheduler", "ensureMetricViews failed — business metrics degraded", { err: String(err) });
  }

  // Startup init — self-create the transactional outbox table (System 4). The
  // scheduler runs as the DB OWNER (clinic_user), so THIS container provisions it;
  // make prod-deploy restarts without db:init. Idempotent + create-if-absent.
  // Non-fatal: a failure here just degrades outbox delivery, not the whole boot.
  try {
    await ensureOutboxTable();
    // Re-apply clinic_api's INSERT grant every boot: make prod-deploy skips db:init, so a
    // DB whose clinic_api role predates the grant would 500 every mini-app booking (the
    // producer INSERT is denied). Idempotent; no-op in dev (no clinic_api role).
    await grantOutboxSink();
    logger.info("scheduler", "outbox_messages table + clinic_api grant ensured");
  } catch (err) {
    logger.warn("scheduler", "ensureOutboxTable/grant failed — outbox delivery degraded", { err: String(err) });
  }

  // Startup init — self-create the workflow_state table holding the reconcile_watermark
  // (System 3, Invariant 9). Same rationale as ensureOutboxTable: make prod-deploy restarts
  // WITHOUT db:init. Idempotent + create-if-absent. Non-fatal — a failure here degrades the
  // reconciler (readOrSeedWatermark would throw and cron-reconciler would no-op), not the boot.
  try {
    await ensureReconcileWatermarkTable();
    logger.info("scheduler", "workflow_state table ensured");
  } catch (err) {
    logger.warn("scheduler", "ensureReconcileWatermarkTable failed — reconciler degraded", { err: String(err) });
  }

  // Startup init — self-create the zalo_messages sent-ledger dedup_key column + partial
  // unique index (System 4 hardening, RISK-3). Same rationale as ensureOutboxTable:
  // make prod-deploy restarts without db:init. Non-fatal — a failure only degrades the
  // skip-before-send dedup guard, not the whole boot.
  try {
    await ensureZaloMessagesDedupKey();
    logger.info("scheduler", "zalo_messages dedup_key column ensured");
  } catch (err) {
    logger.warn("scheduler", "ensureZaloMessagesDedupKey failed — send dedup degraded", { err: String(err) });
  }

  // Startup init — ensure MinIO bucket exists before any crawler job runs.
  // Idempotent: fast no-op when bucket already present. Recreates on fresh
  // MinIO volumes (e.g. after a server wipe) so uploads don't fail with
  // NoSuchBucket. Failure here must NOT abort startup — log and continue.
  try {
    await ensureBucket();
    logger.info("scheduler", "MinIO bucket ensured on startup", { bucket: config.minio.bucket });
  } catch (err) {
    logger.error("scheduler", "MinIO ensureBucket failed on startup", {
      err:    err instanceof Error ? err.message : String(err),
      bucket: config.minio.bucket,
    });
  }

  // Startup init — refresh Zalo tokens before any cron jobs fire.
  // Records the run into scheduler_run_log so the stale-threshold path below
  // (handled inside startCronScheduler) can see it.
  const startedAt = new Date();
  let ok = false;
  let errMsg: string | null = null;
  try {
    await refreshTokens();
    ok = true;
    logger.info("scheduler", "Zalo tokens refreshed on startup");
  } catch (err) {
    errMsg = err instanceof Error ? err.message : String(err);
    // Error — not warn. A refresh failure at boot means Zalo sends will break
    // within 25h and requires operator attention.
    logger.error("scheduler", "Zalo token refresh failed on startup", { err: errMsg });
  }
  void insertSchedulerRun({
    job_name:    "cron-zalo-token-refresh",
    started_at:  startedAt,
    finished_at: new Date(),
    ok,
    duration_ms: Date.now() - startedAt.getTime(),
    summary:     null,
    error_msg:   errMsg,
  }).catch((err) => {
    logger.warn("scheduler", "could not record startup refresh run", { err: String(err) });
  });

  await startCronScheduler();
})().catch((err) => {
  console.error("[cron] Failed to start scheduler:", err);
  process.exit(1);
});
