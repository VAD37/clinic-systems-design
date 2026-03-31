import express from "express";
import { registerZaloWebhook } from "./services/zalo/webhook";

const app = express();
const port = Number(process.env.PORT) || 3000;

app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ status: "ok", mode: "zalo" });
});

registerZaloWebhook(app);

app.listen(port, () => {
  console.log(`Zalo webhook service running on port ${port}`);
});
