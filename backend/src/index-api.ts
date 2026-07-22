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

import { createHash } from "node:crypto";
import express, { Request, Response, NextFunction } from "express";
import rateLimit from "express-rate-limit";
import cron from "node-cron";
import Redis from "ioredis";
import { Pool } from "pg";
import { v7 as uuidv7 } from "uuid";
import { config } from "./shared/config";
import { logger, setDbLogger } from "./shared/logger";
import { ensureOpsLogTable, insertOpsLog } from "./shared/db/ops-log";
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
import { notifyAdminsOfNewSchedule } from "./shared/zalo/admin-notify";
import { getHealthReportSnapshot, runHealthReportJob, getBusinessReport, runDailyDigestJob } from "./services/healthcheck/run";
import { ensureMetricViews } from "./services/healthcheck/metrics";
import { ensureZaloMessagesDedupKey } from "./shared/zalo/send";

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

// ── Structured-logger severity sink ────────────────────────────────────────────
// Wire warn/error log lines to the ops_log table so the operator can filter by
// severity in NocoDB. Self-creates the table (make prod-deploy restarts without
// db:init); a failure here just leaves the DB sink off — file/console logging is
// unaffected. Mirrors the alert_state self-create pattern used by healthcheck.
void (async () => {
  try {
    await ensureOpsLogTable();
    setDbLogger(insertOpsLog);
    logger.info("api", "ops_log severity sink wired");
  } catch (err) {
    logger.warn("api", "ops_log ensure failed — severity DB sink disabled", { err: String(err) });
  }
})();

// ── Monitor metric views ────────────────────────────────────────────────────
// Self-create the four business/ops SQL views on startup (make prod-deploy
// restarts without db:init). Same pattern as ensureOpsLogTable above. A failure
// here just means /health/report's business section + the digest degrade to empty
// slices — the collectors are each isolated and never throw.
void (async () => {
  try {
    await ensureMetricViews();
    logger.info("api", "monitor metric views ensured");
  } catch (err) {
    logger.warn("api", "ensureMetricViews failed — business metrics degraded", { err: String(err) });
  }
})();

// ── zalo_messages sent-ledger dedup column ──────────────────────────────────
// Self-create the dedup_key column + partial unique index (System 4 hardening,
// RISK-3). The API container also writes zalo_messages (admin-notify / inbound
// webhook via logMessage), so the column must exist here too. make prod-deploy
// restarts without db:init. Non-fatal — a failure only degrades send dedup.
void (async () => {
  try {
    await ensureZaloMessagesDedupKey();
    logger.info("api", "zalo_messages dedup_key column ensured");
  } catch (err) {
    logger.warn("api", "ensureZaloMessagesDedupKey failed — send dedup degraded", { err: String(err) });
  }
})();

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
//
// IP-block degraded mode: Zalo error -501 ("Personal information is limited
// due to IP address not inside Vietnam") only applies to graph.zalo.me user
// lookups — not to ZNS/OA messaging APIs. When the host runs outside Vietnam,
// we cannot verify the token but we still want bookings to land. In that
// case we synthesize a zaloUserId from a hash of the access token, set
// res.locals.zaloVerified = false, and continue. Other auth failures still 401.

// Stable per-access-token synthetic ID used while Zalo IP block is active.
// Same token → same ID, so within a single SDK session same-day rebooking still
// upserts. Cross-session continuity is lost when the token rotates (acceptable
// degradation until the egress IP issue is fixed).
function synthesizeZaloUserId(accessToken: string): string {
  return "unverified:" + createHash("sha256").update(accessToken).digest("hex").slice(0, 32);
}

function isZaloIpBlockError(err: unknown): boolean {
  return String(err).includes("error=-501");
}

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
    res.locals["zaloProfile"]  = profile;
    res.locals["zaloUserId"]   = profile.id;
    res.locals["zaloName"]     = profile.name ?? null;
    res.locals["zaloVerified"] = true;
    // Background: track every authenticated user — fire and forget, never blocks response
    void upsertZaloContactCache(profile, null).catch((err: Error) => {
      logger.warn("api", "Failed to track Zalo contact on auth", {
        zalo_user_id: profile.id,
        message: err.message,
      });
    });
    next();
  } catch (err) {
    if (isZaloIpBlockError(err)) {
      const synthId = synthesizeZaloUserId(accessToken);
      logger.warn("api", "Zalo verification skipped (IP block) — degraded auth", {
        path: req.path,
        synth_user_id: synthId,
      });
      res.locals["zaloProfile"]  = null;
      res.locals["zaloUserId"]   = synthId;
      res.locals["zaloName"]     = null;
      res.locals["zaloVerified"] = false;
      next();
      return;
    }
    logger.warn("api", "Zalo token verification failed", { path: req.path, message: String(err) });
    res.status(401).json({ ok: false, error: "Invalid or expired token" });
  }
}

// Soft-identify: never calls Zalo, never returns 401. Used by /appointments so
// bookings work even when the host is geo-blocked from graph.zalo.me OR the
// caller has no Zalo token at all. Trust degradation accepted by the operator.
//   - Bearer token present  → "unverified:<sha256-of-token/24>" (stable per session)
//   - Bearer token absent   → "anon:<uuidv7>" (per-request, no dedup)
function softZaloIdentify(req: Request, res: Response, next: NextFunction): void {
  const auth = req.headers["authorization"];
  const accessToken = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
  res.locals["zaloProfile"]  = null;
  res.locals["zaloUserId"]   = accessToken ? synthesizeZaloUserId(accessToken) : "anon:" + uuidv7();
  res.locals["zaloName"]     = null;
  res.locals["zaloVerified"] = false;
  next();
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

// Internal-only consolidated health board (no auth, not routed via Traefik —
// only reachable on prodnet / the VM). One call shows every container's liveness
// plus crawler/zalo/daily-reset status. 200 when healthy, 503 when anything is
// `down`. Inspect on the VM:
//   docker exec clinic_backend_api node -e "fetch('http://localhost:'+(process.env.PORT||3002)+'/health/report').then(r=>r.text()).then(console.log)"
app.get("/health/report", async (_req: Request, res: Response) => {
  try {
    const report = await getHealthReportSnapshot();
    // Additive `business` section (Phase E monitor) — new-patient trend, message
    // outcomes, job health, backlog, cached ~5 min. Purely informational: a
    // failure here degrades it to null and NEVER flips the health status code,
    // and the {healthy, alerts[], checks[]} shape is preserved (field added, not
    // reshaped).
    const business = await getBusinessReport().catch((err: unknown) => {
      logger.warn("api", "business section failed — omitting from /health/report", { message: String(err) });
      return null;
    });
    res.status(report.healthy ? 200 : 503).json({ ...report, business });
  } catch (err) {
    logger.error("api", "health report failed", { message: String(err) });
    res.status(500).json({ ok: false, error: "health report failed" });
  }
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
    const profile    = res.locals["zaloProfile"] as ZaloGraphProfile | null;
    const zaloUserId = res.locals["zaloUserId"] as string;
    const verified   = res.locals["zaloVerified"] as boolean;
    const accessToken = (req.headers["authorization"] as string).slice(7);

    // Degraded path: Zalo IP block prevents Graph API calls. Return what little
    // we have so the mini app keeps working — phone resolution also requires
    // Graph and will fail with -501, so skip it.
    if (!verified || !profile) {
      res.json({
        ok: true,
        data: { id: zaloUserId, name: null, phone: null, avatarUrl: null },
      } satisfies MiniAppProfileResponse);
      return;
    }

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

// POST /api/v1/appointments — appointment submission, soft identity.
// Operator chose to drop Zalo verification on this endpoint: the GCP host is
// geo-blocked from graph.zalo.me, so verification can't run anyway, and we
// want bookings to land regardless of whether the caller is a Zalo mini app.
// Trust model: rate-limit + per-IP throttle only. No 401 path.
app.post(
  "/api/v1/appointments",
  appointmentLimiter,
  softZaloIdentify,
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
      const booking_time = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Ho_Chi_Minh",
        hour: "2-digit", minute: "2-digit", hour12: false,
      }).format(vnScheduled);
      // softZaloIdentify never gives us a real Zalo UID — leave zaloId null so
      // dispatch() takes the ZBS phone path. If phone is missing the send will
      // fail inside the .catch() below, which is fine: appointment is already saved.
      const msgRecipient: ZaloRecipient = {
        phone:  row.phone ?? "",
        zaloId: null,
      };
      void sendScheduleConfirm(msgRecipient, {
        customer_name:   row.name,
        booking_date:    vnScheduled,
        booking_time,
        confirmation_id: String(saved.confirmation_id),
      }).catch((err: unknown) => {
        logger.error("api", "Failed to send schedule confirm", {
          id: saved.id,
          zalo_user_id: zaloUserId,
          message: String(err),
        });
      });

      // Fire-and-forget: notify configured OA admins via chat (free-text CS message)
      void notifyAdminsOfNewSchedule({
        customer_name:   row.name,
        phone:           row.phone,
        scheduled_at:    vnScheduled,
        symptoms:        row.symptoms,
        additional_help: row.additional_help,
        confirmation_id: saved.confirmation_id,
      }).catch((err: unknown) => {
        logger.error("api", "Failed to notify admins of new schedule", {
          id: saved.id,
          confirmation_id: saved.confirmation_id,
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

// ── Health report + near-real-time critical alerting ────────────────────────────
// Runs every ~15 min (HEALTHCHECK_CRON) so a critical condition — Zalo billing
// down (-137), token refresh failing/stale, or a service down — pages within one
// interval instead of waiting for a daily digest. Dedup + recovery live in
// alert_state (see services/healthcheck/alert-state.ts), so an ongoing incident
// re-emails at most once per HEALTHCHECK_ALERT_REPEAT_HOURS. The Healthchecks.io
// dead-man's-switch is pinged on every run; set its monitor period to ~2× the cron.
const HEALTHCHECK_CRON = config.healthcheck.cron;
if (config.healthcheck.enabled) {
  // The dedup table (alert_state) self-creates inside reconcileAlerts on first
  // run — no db:init needed after `make prod-deploy`.
  cron.schedule(HEALTHCHECK_CRON, () => {
    void runHealthReportJob().catch((err: unknown) => {
      logger.error("api", "health report job failed", { message: String(err) });
    });
  });
  logger.info("api", "health report scheduled", { cron: HEALTHCHECK_CRON });
}

// ── Daily business digest (Phase E monitor) ─────────────────────────────────
// A DISTINCT cron from the alert loop: once a day (07:00 VN by default) it emails
// the business block — new-patient trend, yesterday's messages, per-job health,
// backlog — via renderBusinessDigest (its own subject/render path). Gated by
// MONITOR_DIGEST_ENABLED so dev/test never schedule it or send mail. The alert
// email above stays lean and alarm-only; business numbers live only here.
const MONITOR_DIGEST_CRON = config.monitor.digestCron;
if (config.monitor.digestEnabled) {
  cron.schedule(MONITOR_DIGEST_CRON, () => {
    void runDailyDigestJob().catch((err: unknown) => {
      logger.error("api", "business digest job failed", { message: String(err) });
    });
  });
  logger.info("api", "business digest scheduled", { cron: MONITOR_DIGEST_CRON });
}
