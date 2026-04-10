/**
 * index-api.ts — Public API server for the Zalo mini app.
 *
 * Runs as `backend-api` Docker container (production-api Dockerfile target).
 * DB user: clinic_api — SELECT on all tables, INSERT/UPDATE on zalo_contacts + miniapp_appointments.
 * Cache:   Redis, TTL 300 s. Falls back to Postgres on Redis miss/error.
 *
 * Routes:
 *   GET  /health                  → { ok: true, mode: "api" }
 *   GET  /api/v1/clinic           → { ok: true, data: ClinicPublicData }
 *   GET  /api/v1/clinic/hours     → { ok: true, data: { working_hours, clinic_hours_override } }
 *   POST /api/v1/zalo/user        → Zalo-verified user tracking (mini app calls on open)
 *   POST /api/v1/zalo/phone       → Zalo-verified phone number resolution + caching
 *   POST /api/v1/appointments     → Zalo-verified appointment submission
 */

import express, { Request, Response, NextFunction } from "express";
import rateLimit from "express-rate-limit";
import Redis from "ioredis";
import { Pool } from "pg";
import { v7 as uuidv7 } from "uuid";
import { config } from "./shared/config";
import { logger } from "./shared/logger";
import type {
  MiniAppAppointmentInsert,
  MiniAppAppointmentRequest,
  MiniAppProfileResponse,
  WorkingHours,
  ClinicHoursOverride,
  ZaloGraphProfile,
} from "./shared/schema";
import { fetchPhoneNumberFromZalo } from "./services/zalo/resolve-phone";
import { verifyZaloToken } from "./services/zalo/verify-token";
import { sendScheduleConfirm } from "./shared/zalo/templates";
import type { ZaloRecipient } from "./shared/zalo/templates";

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
app.set("trust proxy", 1); // Traefik sits directly in front — trust one hop

// ── Rate limiter — appointment submissions only ──────────────────────────────
// Lightweight in-process guard against DOS / credential stuffing.
// Cloudflare handles volumetric attacks at the edge before requests reach here.

const appointmentLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,   // 15-minute window
  limit: 5,                   // max 5 submissions per IP per 15 min
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { ok: false, error: "Too many requests — please try again later" },
  skipSuccessfulRequests: false,
});

const zaloProfileLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,                  // generous — mini app auto-calls on open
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
  //log token for debugging.
  logger.info("api", "Verifying Zalo token", { token: accessToken });
  try {
    const profile = await verifyZaloToken(accessToken);
    res.locals["zaloProfile"] = profile;
    res.locals["zaloUserId"] = profile.id;
    res.locals["zaloName"]   = profile.name ?? null;
    // Background: track every authenticated user — fire and forget, never blocks response
    void upsertZaloContactCache(profile, null).catch((err: Error) => {
      logger.warn("api", "Failed to track Zalo contact on auth", {
        zalo_user_id: profile.id,
        message: err.message,
      });
    });
    next();
  } catch (err) {
    logger.warn("api", "Zalo token verification failed", { message: String(err) });
    res.status(401).json({ ok: false, error: "Invalid or expired token" });
  }
}

// ── Input validation ──────────────────────────────────────────────────────────

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const TIMESTAMPTZ_RE =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

function isDayHours(v: unknown): boolean {
  if (v === null) return true;
  if (typeof v !== "object" || v === undefined) return false;
  const d = v as Record<string, unknown>;
  return typeof d["open"] === "string" && TIME_RE.test(d["open"])
      && typeof d["close"] === "string" && TIME_RE.test(d["close"]);
}

function isWorkingHours(v: unknown): v is WorkingHours {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return DAYS.every((d) => d in o && isDayHours(o[d]));
}

function isClinicHoursOverride(v: unknown): v is ClinicHoursOverride {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  if (typeof o["from"] !== "string" || !DATE_RE.test(o["from"])) return false;
  if (typeof o["to"] !== "string" || !DATE_RE.test(o["to"])) return false;
  if (typeof o["reason"] !== "string") return false;
  if (o["open"] !== undefined && o["open"] !== null && (typeof o["open"] !== "string" || !TIME_RE.test(o["open"]))) return false;
  if (o["close"] !== undefined && o["close"] !== null && (typeof o["close"] !== "string" || !TIME_RE.test(o["close"]))) return false;
  return true;
}

function validateAppointmentBody(body: unknown): string | null {
  if (!body || typeof body !== "object") return "Request body must be JSON";
  const b = body as Record<string, unknown>;
  if (typeof b["name"] !== "string" || b["name"].trim().length === 0) return "name is required";
  if (typeof b["symptoms"] !== "string" || b["symptoms"].trim().length === 0) return "symptoms is required";
  if (typeof b["scheduledAt"] !== "string" || !TIMESTAMPTZ_RE.test(b["scheduledAt"])) {
    return "scheduledAt must be ISO 8601 timestamptz";
  }
  if (Number.isNaN(Date.parse(b["scheduledAt"]))) return "scheduledAt must be a valid timestamp";
  if ((b["name"] as string).length > 200) return "name too long";
  if ((b["symptoms"] as string).length > 2000) return "symptoms too long";
  if (b["phone"] !== undefined && typeof b["phone"] !== "string") return "phone must be a string";
  if (b["address"] !== undefined && typeof b["address"] !== "string") return "address must be a string";
  if (b["additionalHelp"] !== undefined && typeof b["additionalHelp"] !== "string") return "additionalHelp must be a string";
  return null;
}

async function readCachedPhoneNumber(zaloUserId: string): Promise<string | null> {
  const result = await dbWrite.query<{ phone: string | null }>(
    "SELECT phone FROM zalo_contacts WHERE zalo_id = $1 LIMIT 1",
    [zaloUserId],
  );

  const phone = result.rows[0]?.phone?.trim();
  return phone ? phone : null;
}

const MAX_APPOINTMENTS_PER_UID_PER_DAY = 5;

/**
 * Count how many distinct appointment slots this Zalo UID has created today (VN timezone).
 * Each unique scheduled_at date = one row (upserts overwrite, not add).
 * Used to cap spam before reaching the DB upsert.
 */
async function countUserAppointmentsToday(zaloUserId: string): Promise<number> {
  const result = await dbWrite.query<{ count: string }>(
    `SELECT COUNT(*) AS count
     FROM miniapp_appointments
     WHERE zalo_user_id = $1
       AND (created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
           = (NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`,
    [zaloUserId],
  );
  return Number(result.rows[0]?.count ?? 0);
}

// Normalize Vietnamese phone numbers to local 0-prefixed format before storing/returning.
// +84900000000 → 0900000000,  84900000000 (11 digits) → 0900000000
function normalizeVietnamesePhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const t = phone.trim();
  if (t.startsWith("+84")) return "0" + t.slice(3);
  if (/^84\d{9}$/.test(t)) return "0" + t.slice(2);
  return t || null;
}

async function upsertZaloContactCache(profile: ZaloGraphProfile, phone: string | null): Promise<void> {
  const avatarUrl = profile.picture?.data?.url ?? null;

  await dbWrite.query(
    `INSERT INTO zalo_contacts (zalo_id, phone, display_name, avatar_url, raw_data, synced_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (zalo_id) DO UPDATE SET
       phone        = COALESCE(EXCLUDED.phone, zalo_contacts.phone),
       display_name = EXCLUDED.display_name,
       avatar_url   = EXCLUDED.avatar_url,
       raw_data     = EXCLUDED.raw_data,
       synced_at    = NOW()`,
    [
      profile.id,
      normalizeVietnamesePhone(phone),
      profile.name ?? null,
      avatarUrl,
      JSON.stringify(profile),
    ],
  );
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

app.get("/api/v1/clinic/hours", async (_req: Request, res: Response) => {
  try {
    const result = await db.query<{ key: string; value: string }>(
      `SELECT key, value FROM clinic_config WHERE key IN ($1, $2)`,
      ["working_hours", "clinic_hours_override"],
    );

    const row = (k: string) => result.rows.find((r) => r.key === k);

    let working_hours: WorkingHours | null = null;
    let overrides: ClinicHoursOverride[] = [];

    const whRaw = row("working_hours");
    if (whRaw) {
      const parsed: unknown = JSON.parse(whRaw.value);
      if (isWorkingHours(parsed)) working_hours = parsed;
      else logger.warn("api", "working_hours failed validation — returning null");
    }

    const ovRaw = row("clinic_hours_override");
    if (ovRaw) {
      const parsed: unknown = JSON.parse(ovRaw.value);
      if (Array.isArray(parsed) && parsed.every(isClinicHoursOverride)) {
        overrides = parsed as ClinicHoursOverride[];
      } else {
        logger.warn("api", "clinic_hours_override failed validation — returning []");
      }
    }

    res.json({ ok: true, data: { working_hours, clinic_hours_override: overrides } });
  } catch (err) {
    logger.error("api", "Failed to fetch clinic hours", { message: String(err) });
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
});

// POST /api/v1/zalo/profile — mini app calls on open.
// Verifies identity via Bearer token, resolves + caches phone if phoneToken provided,
// and returns the user's profile (id, name, phone, avatarUrl) in one response.
// Replaces the old /zalo/user + /zalo/phone split.
app.post(
  "/api/v1/zalo/profile",
  zaloProfileLimiter,
  requireZaloAuth,
  async (req: Request, res: Response): Promise<void> => {
    const profile    = res.locals["zaloProfile"] as ZaloGraphProfile;
    const zaloUserId = res.locals["zaloUserId"] as string;
    const accessToken = (req.headers["authorization"] as string).slice(7);

    // Parse optional one-time phone token from body (strict — must be non-empty string)
    const rawBody = req.body as Record<string, unknown>;
    const phoneToken =
      typeof rawBody["phoneToken"] === "string" && rawBody["phoneToken"].trim()
        ? rawBody["phoneToken"].trim()
        : undefined;

    let phone: string | null = null;

    try {
      if (phoneToken) {
        // Fresh lookup via Zalo Graph API — one-time token from getPhoneNumber()
        const raw = await fetchPhoneNumberFromZalo(accessToken, phoneToken);
        phone = normalizeVietnamesePhone(raw);
        // Persist resolved phone — fire and forget
        void upsertZaloContactCache(profile, phone).catch((err: Error) => {
          logger.error("api", "Failed to persist phone in profile endpoint", {
            zalo_user_id: zaloUserId, message: err.message,
          });
        });
      } else {
        // Cache hit — check DB (requireZaloAuth already upserted the contact row)
        phone = normalizeVietnamesePhone(await readCachedPhoneNumber(zaloUserId));
      }
    } catch (err) {
      logger.warn("api", "Phone resolution failed in profile endpoint", {
        zalo_user_id: zaloUserId, message: String(err),
      });
      // Non-fatal: return profile without phone
    }

    const avatarUrl = profile.picture?.data?.url ?? null;

    res.json({
      ok: true,
      data: { id: zaloUserId, name: profile.name ?? null, phone, avatarUrl },
    } satisfies MiniAppProfileResponse);
  },
);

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

    const body = req.body as MiniAppAppointmentRequest;

    const zaloUserId = res.locals["zaloUserId"] as string;

    // Per-UID daily cap — prevents a single account from flooding the schedule
    const todayCount = await countUserAppointmentsToday(zaloUserId);
    if (todayCount >= MAX_APPOINTMENTS_PER_UID_PER_DAY) {
      res.status(429).json({
        ok: false,
        error: "Bạn đã đặt lịch quá nhiều lần hôm nay. Vui lòng thử lại vào ngày mai.",
      });
      return;
    }

    const row: MiniAppAppointmentInsert = {
      id:               uuidv7(),
      zalo_user_id:     zaloUserId,
      zalo_name:        (res.locals["zaloName"] as string | null) ?? null,
      name:             body.name.trim(),
      phone:            body.phone?.trim() ?? null,
      address:          body.address?.trim() ?? null,
      symptoms:         body.symptoms.trim(),
      scheduled_at:     new Date(body.scheduledAt),
      additional_help:  body.additionalHelp?.trim() ?? null,
    };

    try {
      // CTE computes the next confirmation_id for this appointment date before the upsert.
      // ON CONFLICT: same (zalo_user_id, date) → update all fields, keep original confirmation_id.
      const result = await dbWrite.query<{ id: string; confirmation_id: number }>(
        `WITH next_id AS (
           SELECT COALESCE(MAX(confirmation_id), 0) + 1 AS cid
           FROM miniapp_appointments
           WHERE (scheduled_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
               = ($8 AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
         )
         INSERT INTO miniapp_appointments
           (id, zalo_user_id, zalo_name, name, phone, address,
            symptoms, scheduled_at, additional_help, confirmation_id)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9, next_id.cid
         FROM next_id
         ON CONFLICT (zalo_user_id, ((scheduled_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date))
         DO UPDATE SET
           zalo_name       = EXCLUDED.zalo_name,
           name            = EXCLUDED.name,
           phone           = EXCLUDED.phone,
           address         = EXCLUDED.address,
           symptoms        = EXCLUDED.symptoms,
           scheduled_at    = EXCLUDED.scheduled_at,
           additional_help = EXCLUDED.additional_help
         RETURNING id, confirmation_id`,
        [
          row.id, row.zalo_user_id, row.zalo_name, row.name,
          row.phone, row.address, row.symptoms,
          row.scheduled_at, row.additional_help,
        ],
      );

      const saved = result.rows[0]!;

      logger.info("api", "Appointment submitted", {
        id: saved.id,
        zalo_user_id: row.zalo_user_id,
        scheduled_at: row.scheduled_at.toISOString(),
        confirmation_id: saved.confirmation_id,
      });

      res.status(201).json({ ok: true, id: saved.id, confirmationId: saved.confirmation_id });

      // Fire-and-forget: send schedule confirmation Zalo message (template 565519)
      const vnScheduled = new Date(body.scheduledAt);
      const booking_date = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Ho_Chi_Minh",
        day: "2-digit", month: "2-digit", year: "numeric",
      }).format(vnScheduled);
      const booking_time = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Ho_Chi_Minh",
        hour: "2-digit", minute: "2-digit", hour12: false,
      }).format(vnScheduled);
      const msgRecipient: ZaloRecipient = {
        phone:  row.phone ?? "",
        zaloId: zaloUserId,
      };
      void sendScheduleConfirm(msgRecipient, {
        customer_name:   row.name,
        booking_date,
        booking_time,
        confirmation_id: String(saved.confirmation_id),
      }).catch((err: unknown) => {
        logger.error("api", "Failed to send schedule confirm", {
          id: saved.id,
          zalo_user_id: zaloUserId,
          message: String(err),
        });
      });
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
