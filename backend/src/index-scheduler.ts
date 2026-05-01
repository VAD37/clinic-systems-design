import express, { Request, Response } from "express";
import { startCronScheduler } from "./services/scheduler/scheduler";
import { config } from "./shared/config";
import { getTokenExpiry, refreshTokens } from "./shared/zalo/auth";
import { insertSchedulerRun } from "./shared/db/scheduler-log";
import { ensureBucket } from "./services/db-sync/minio";
import { logger } from "./shared/logger";

const app = express();
const port = config.app.port;

app.use(express.json());

app.get("/health", (_req: Request, res: Response) => {
  res.json({ status: "ok", mode: "scheduler" });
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

app.listen(port, () => {
  console.log(`Scheduler service running on port ${port}`);
});

(async () => {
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
