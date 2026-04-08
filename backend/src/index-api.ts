/**
 * index-api.ts — Public read-only API server for the Zalo mini app.
 *
 * Runs as `backend-api` Docker container (production-api Dockerfile target).
 * DB user: clinic_reader (SELECT-only on the clinic DB).
 * Cache:   Redis, TTL 300 s. Falls back to Postgres on Redis miss/error.
 *
 * Routes:
 *   GET /health          → { ok: true, mode: "api" }
 *   GET /api/v1/clinic   → { ok: true, data: ClinicPublicData }
 */

import express, { Request, Response } from "express";
import Redis from "ioredis";
import { Pool } from "pg";
import { config } from "./shared/config";
import { logger } from "./shared/logger";

// ── Postgres (read-only) ──────────────────────────────────────────────────────

const db = new Pool({
  host:     config.db.host,
  port:     config.db.port,
  database: config.db.name,
  user:     config.db.user,
  password: config.db.password(),
  max: 5,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

db.on("error", (err) => {
  logger.error("api", "DB pool error", { message: err.message });
});

// ── Redis (optional — degrades gracefully) ────────────────────────────────────

let redis: Redis | null = null;

function connectRedis(): void {
  redis = new Redis(config.redis.url, {
    lazyConnect: false,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  redis.on("error", (err: Error) => {
    logger.warn("api", "Redis error — operating without cache", { message: err.message });
    redis = null;
  });
  redis.on("connect", () => {
    logger.info("api", "Redis connected");
  });
}

connectRedis();

// ── Public key whitelist ──────────────────────────────────────────────────────
// Only these clinic_config keys are exposed — never cron configs or internal state.

const PUBLIC_CLINIC_KEYS = [
  "clinic_name",
  "clinic_address",
  "clinic_phone",
  "working_hours",
  "clinic_hours_override",
] as const;

const CACHE_KEY = "clinic:config:v2";
const CACHE_TTL_S = 300; // 5 minutes

type ClinicPublicData = Record<typeof PUBLIC_CLINIC_KEYS[number], string | undefined>;

// ── Cache helpers ─────────────────────────────────────────────────────────────

async function readCache(): Promise<ClinicPublicData | null> {
  if (!redis) return null;
  try {
    const raw = await redis.get(CACHE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as ClinicPublicData;
  } catch {
    return null;
  }
}

async function writeCache(data: ClinicPublicData): Promise<void> {
  if (!redis) return;
  try {
    await redis.set(CACHE_KEY, JSON.stringify(data), "EX", CACHE_TTL_S);
  } catch {
    // cache write failure is non-fatal
  }
}

// ── Data fetcher ──────────────────────────────────────────────────────────────

async function getClinicData(): Promise<ClinicPublicData> {
  const cached = await readCache();
  if (cached) return cached;

  const placeholders = PUBLIC_CLINIC_KEYS.map((_, i) => `$${i + 1}`).join(", ");
  const result = await db.query<{ key: string; value: string }>(
    `SELECT key, value FROM clinic_config WHERE key IN (${placeholders})`,
    [...PUBLIC_CLINIC_KEYS],
  );

  const data: Partial<ClinicPublicData> = {};
  for (const row of result.rows) {
    data[row.key as typeof PUBLIC_CLINIC_KEYS[number]] = row.value;
  }

  await writeCache(data as ClinicPublicData);
  return data as ClinicPublicData;
}

// ── Express app ───────────────────────────────────────────────────────────────

const app = express();

// CORS — public read-only data; Zalo mini app requests come from h5.zdn.vn
app.use((_req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Max-Age", "86400");
  next();
});

// Preflight fast-path
app.options("*", (_req, res) => res.sendStatus(204));

app.get("/health", (_req: Request, res: Response) => {
  res.json({ ok: true, mode: "api" });
});

app.get("/api/v1/clinic", async (_req: Request, res: Response) => {
  try {
    const data = await getClinicData();
    res.json({ ok: true, data });
  } catch (err) {
    logger.error("api", "Failed to fetch clinic data", { message: String(err) });
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

const port = config.app.port;
app.listen(port, () => {
  logger.info("api", `Clinic public API running on port ${port}`);
});
