import express from "express";
import { registerZaloWebhook } from "./services/zalo/webhook";
import { startCronScheduler } from "./services/cron/scheduler";

const app = express();
const port = Number(process.env.PORT) || 3000;

app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

registerZaloWebhook(app);
startCronScheduler();

app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});
