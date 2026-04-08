/**
 * index-api.ts — Public API server for the Zalo mini app.
 *
 * Runs as `backend-api` Docker container (production-api Dockerfile target).
 * DB user: clinic_reader (SELECT-only) for GET routes.
 *         clinic_user (write) for POST /api/v1/appointments.
 * Cache:   Redis, TTL 300 s. Falls back to Postgres on Redis miss/error.
 *
 * Routes:
 *   GET  /health                  → { ok: true, mode: "api" }
 *   GET  /api/v1/clinic           → { ok: true, data: ClinicPublicData }
 *   POST /api/v1/appointments     → Zalo-verified appointment submission
 */

import express, { Request, Response, NextFunction } from "express";
import rateLimit from "express-rate-limit";
import Redis from "ioredis";
import { Pool } from "pg";
import { v7 as uuidv7 } from "uuid";
import { config } from "./shared/config";
import { logger } from "./shared/logger";
import type { MiniAppAppointmentInsert } from "./shared/schema";
import { verifyZaloToken } from "./services/zalo/verify-token";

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
  logger.error("api", "DB pool error (read)", { message: err.message });
});

// ── Postgres (write — for appointment inserts) ────────────────────────────────

const dbWrite = new Pool({
  host:     config.db.host,
  port:     config.db.port,
  database: config.db.name,
  user:     config.db.user,
  password: config.db.password(),
  max: 3,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

dbWrite.on("error", (err) => {
  logger.error("api", "DB pool error (write)", { message: err.message });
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

// ── Rate limiter — appointment submissions only ──────────────────────────────
// Lightweight in-process guard against DOS / credential stuffing.
// Cloudflare handles volumetric attacks at the edge before requests reach here.

const appointmentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,   // 15-minute window
  limit: 15,                   // max 15 submissions per IP per window
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { ok: false, error: "Too many requests — please try again later" },
  skipSuccessfulRequests: false,
});

// ── CORS ──────────────────────────────────────────────────────────────────────
// Zalo mini app runs inside h5.zdn.vn; allow both GET and POST.

app.use((_req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Max-Age", "86400");
  next();
});

// Preflight fast-path
app.options("*", (_req, res) => res.sendStatus(204));

// JSON body parser (only needed for POST routes)
app.use(express.json({ limit: "16kb" }));

// ── Zalo auth middleware ──────────────────────────────────────────────────────
// Validates Bearer token against Zalo Open API (with appsecret_proof).
// Attaches zaloUserId + zaloName to res.locals on success.

async function requireZaloAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const auth = req.headers["authorization"];
  if (!auth || !auth.startsWith("Bearer ")) {
    res.status(401).json({ ok: false, error: "Missing authorization" });
    return;
  }
  const accessToken = auth.slice(7);
  try {
    const profile = await verifyZaloToken(accessToken);
    res.locals["zaloUserId"] = profile.id;
    res.locals["zaloName"]   = profile.name ?? null;
    next();
  } catch (err) {
    logger.warn("api", "Zalo token verification failed", { message: String(err) });
    res.status(401).json({ ok: false, error: "Invalid or expired token" });
  }
}

// ── Input validation ──────────────────────────────────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function validateAppointmentBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return "Request body must be JSON";
  const b = body as Record<string, unknown>;
  if (typeof b["name"] !== "string" || b["name"].trim().length === 0) return "name is required";
  if (typeof b["symptoms"] !== "string" || b["symptoms"].trim().length === 0) return "symptoms is required";
  if (typeof b["date"] !== "string" || !DATE_RE.test(b["date"])) return "date must be YYYY-MM-DD";
  if (typeof b["time"] !== "string" || !TIME_RE.test(b["time"])) return "time must be HH:MM";
  if ((b["name"] as string).length > 200) return "name too long";
  if ((b["symptoms"] as string).length > 2000) return "symptoms too long";
  if (b["phone"] !== undefined && typeof b["phone"] !== "string") return "phone must be a string";
  if (b["address"] !== undefined && typeof b["address"] !== "string") return "address must be a string";
  if (b["additionalHelp"] !== undefined && typeof b["additionalHelp"] !== "string") return "additionalHelp must be a string";
  return null;
}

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

// POST /api/v1/appointments — Zalo-authenticated appointment submission
// Flow: rate-limit → Zalo token verification → input validation → DB insert
app.post(
  "/api/v1/appointments",
  appointmentLimiter,
  requireZaloAuth,
  async (req: Request, res: Response): Promise<void> => {
    const validationError = validateAppointmentBody(req.body);
    if (validationError) {
      res.status(400).json({ ok: false, error: validationError });
      return;
    }

    const body = req.body as {
      name: string;
      symptoms: string;
      date: string;
      time: string;
      phone?: string;
      address?: string;
      additionalHelp?: string;
    };

    const row: MiniAppAppointmentInsert = {
      id:               uuidv7(),
      zalo_user_id:     res.locals["zaloUserId"] as string,
      zalo_name:        (res.locals["zaloName"] as string | null) ?? null,
      name:             body.name.trim(),
      phone:            body.phone?.trim() ?? null,
      address:          body.address?.trim() ?? null,
      symptoms:         body.symptoms.trim(),
      appointment_date: body.date,
      appointment_time: body.time,
      additional_help:  body.additionalHelp?.trim() ?? null,
    };

    try {
      await dbWrite.query(
        `INSERT INTO miniapp_appointments
           (id, zalo_user_id, zalo_name, name, phone, address,
            symptoms, appointment_date, appointment_time, additional_help)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          row.id, row.zalo_user_id, row.zalo_name, row.name,
          row.phone, row.address, row.symptoms,
          row.appointment_date, row.appointment_time, row.additional_help,
        ],
      );

      logger.info("api", "Appointment submitted", {
        id: row.id,
        zalo_user_id: row.zalo_user_id,
        date: row.appointment_date,
        time: row.appointment_time,
      });

      res.status(201).json({ ok: true, id: row.id });
    } catch (err) {
      logger.error("api", "Failed to insert appointment", { message: String(err) });
      res.status(500).json({ ok: false, error: "Internal server error" });
    }
  },
);

// ── Start ─────────────────────────────────────────────────────────────────────

const port = config.app.port;
app.listen(port, () => {
  logger.info("api", `Clinic public API running on port ${port}`);
});
