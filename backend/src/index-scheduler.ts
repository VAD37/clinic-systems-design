import express from "express";
import { startCronScheduler } from "./services/scheduler/scheduler";
import { config } from "./shared/config";
import { refreshTokens } from "./shared/zalo/auth";
import { logger } from "./shared/logger";

const app = express();
const port = config.app.port;

app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ status: "ok", mode: "scheduler" });
});

app.listen(port, () => {
  console.log(`Scheduler service running on port ${port}`);
});

(async () => {
  // Startup init — refresh Zalo tokens before any cron jobs fire
  try {
    await refreshTokens();
    logger.info("scheduler", "Zalo tokens refreshed on startup");
  } catch (err) {
    // Don't crash — cron jobs that need Zalo will fail individually
    logger.warn("scheduler", "Zalo token refresh failed on startup (cron jobs will retry)", {
      err: err instanceof Error ? err.message : String(err),
    });
  }

  await startCronScheduler();
})().catch((err) => {
  console.error("[cron] Failed to start scheduler:", err);
  process.exit(1);
});
