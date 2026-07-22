import express from "express";
import { registerZaloWebhook } from "./services/zalo/webhook";
import { startCronScheduler } from "./services/scheduler/scheduler";
import { config } from "./shared/config";
import { logger, setDbLogger } from "./shared/logger";
import { ensureOpsLogTable, insertOpsLog } from "./shared/db/ops-log";
import { ensureOutboxTable } from "./shared/db/outbox";
import { ensureZaloMessagesDedupKey } from "./shared/zalo/send";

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

// Wire the warn/error severity sink to ops_log (self-creates the table). A failure
// here just leaves the DB sink off — file/console logging is unaffected.
void (async () => {
  try {
    await ensureOpsLogTable();
    setDbLogger(insertOpsLog);
    logger.info("dev", "ops_log severity sink wired");
  } catch (err) {
    logger.warn("dev", "ops_log ensure failed — severity DB sink disabled", { err: String(err) });
  }
})();

// Self-create the outbox table + the zalo_messages sent-ledger dedup_key column so the
// legacy combined dev entrypoint runs the delivery worker against a provisioned schema.
// Both idempotent + non-fatal (mirror the scheduler/api boot ensures).
void (async () => {
  try {
    await ensureOutboxTable();
    await ensureZaloMessagesDedupKey();
    logger.info("dev", "outbox table + zalo_messages dedup_key ensured");
  } catch (err) {
    logger.warn("dev", "outbox/dedup ensure failed — delivery dedup degraded", { err: String(err) });
  }
})();

// Start cron scheduler after server is listening.
startCronScheduler().catch((err) => {
  console.error("[cron] Failed to start scheduler:", err);
  process.exit(1);
});
