import express from "express";
import { registerZaloWebhook } from "./services/zalo/webhook";
import { startCronScheduler } from "./services/scheduler/scheduler";
import { config } from "./shared/config";

const app = express();
const port = config.app.port;

app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

registerZaloWebhook(app);

app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});

// Start cron scheduler after server is listening.
// startCronScheduler() is async — it loads appCache (file + DB) before registering jobs.
startCronScheduler().catch((err) => {
  console.error("[cron] Failed to start scheduler:", err);
  process.exit(1);
});
