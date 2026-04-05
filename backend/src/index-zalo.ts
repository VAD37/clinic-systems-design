import express from "express";
import { registerZaloWebhook } from "./services/zalo/webhook";
import { config } from "./shared/config";

const app = express();
const port = config.app.port;

app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ status: "ok", mode: "zalo" });
});

registerZaloWebhook(app);

app.listen(port, () => {
  console.log(`Zalo webhook service running on port ${port}`);
});
