/**
 * Central config — single place all services read from.
 * All values come from environment variables (see /.env.example at repo root).
 * Never import process.env directly outside this file.
 *
 * Env file loading (dev only):
 *   - Default:            loads .env.dev from repo root
 *   - NODE_ENV=production: loads .env.production from repo root (if present)
 *   - Docker containers:  env vars already injected — file load is a no-op
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { resolveHeadless } from "./headless";

const _isProd = process.env["NODE_ENV"] === "production";
// Dev CONTAINERS get their env injected by compose, so no .env.dev file exists on
// disk. ENV_FILE_OPTIONAL=1 lets such a container boot instead of throwing on the
// missing-file guard below. Local dev (no container) still requires .env.dev.
const _envFileOptional = process.env["ENV_FILE_OPTIONAL"] === "1";
const _envFile = _isProd ? ".env.production" : ".env.dev";
const _envPath = resolve(__dirname, "../../..", _envFile);
if (existsSync(_envPath)) {
  process.loadEnvFile(_envPath);
} else if (!_isProd && !_envFileOptional) {
  throw new Error(
    `[config] Missing required dev env file: ${_envPath}\n` +
      `Create it by copying .env.example and filling in .env.dev .Or you are not running NODE_ENV=production`
  );
}

function required(key: string): string {
  const val = process.env[key];
  if (!val) throw new Error(`Missing required env var: ${key}`);
  return val;
}

function optional(key: string, fallback: string): string {
  return process.env[key] || fallback;
}

/**
 * Build-mode gate (SAFETY-CRITICAL). Derives the release/debug build mode so that
 * NODE_ENV=production ALWAYS forces "release" — a stray BUILD_MODE=debug in a prod
 * env is ignored. Debug is strictly opt-in and only honoured outside production
 * (default still "release"). Pure so it can be unit-tested without importing this
 * module (which reads env files on import). Single source of truth for the rule —
 * config below calls it, so config.debug.* read the override env vars ONLY in debug.
 */
export function deriveBuildMode(
  nodeEnv: string,
  buildModeEnv: string | undefined,
): "release" | "debug" {
  // Prod check must FAIL SAFE: normalize casing/whitespace so "PRODUCTION" or
  // " production " still forces release. BUILD_MODE stays exact-match "debug" —
  // that direction already fails safe (any unknown/odd casing → release).
  if (nodeEnv.trim().toLowerCase() === "production") return "release";
  return buildModeEnv === "debug" ? "debug" : "release";
}

const nodeEnv = optional("NODE_ENV", "development");

/**
 * Prod fail-loud gate (SAFETY, R6). Prod deploy w/ ANY debug/reroute env var =
 * dangerous misconfig — stray debug leftover could silence/misroute real patient sends.
 * Under NODE_ENV=production, presence of any → THROW at config load → container refuses
 * boot, not silent revert (old fail-safe). Pure → unit-test w/ synthetic env map.
 * Non-prod never gated here (release build ignores vars: deriveBuildMode + config.debug
 * null-gate below). "Present" = non-empty; BUILD_MODE offends only when exactly "debug".
 */
export function assertNoDebugEnvInProd(
  nodeEnvRaw: string,
  env: Record<string, string | undefined>,
): void {
  if (nodeEnvRaw.trim().toLowerCase() !== "production") return;
  const offenders: string[] = [];
  if (env["BUILD_MODE"]?.trim() === "debug") offenders.push("BUILD_MODE=debug");
  for (const key of ["NOTIFY_OVERRIDE_ZALO_ID", "NOTIFY_OVERRIDE_PHONE", "NOTIFY_OVERRIDE_EMAIL", "DEBUG_ZALO_SEND"]) {
    if ((env[key] ?? "").trim() !== "") offenders.push(key);
  }
  if (offenders.length > 0) {
    throw new Error(
      `[config] SAFETY: NODE_ENV=production must carry no debug/reroute env vars, ` +
        `but found: ${offenders.join(", ")}. A production build must never enable the ` +
        `debug send-reroute. Remove these from the prod environment (they belong only ` +
        `in a debug build outside production).`,
    );
  }
}
assertNoDebugEnvInProd(nodeEnv, process.env);

// SAFETY-CRITICAL: a release build ignores every debug/reroute setting even when
// the env var is present. NODE_ENV=production forces "release" (see deriveBuildMode);
// debug is opt-in only outside prod. Everything under config.debug stays null in
// release, and its env vars are not even read.
const _buildMode = deriveBuildMode(nodeEnv, process.env["BUILD_MODE"]);
const _isDebugBuild = _buildMode === "debug";

// Headed Chromium needs an X server; in a headless container a headed launch
// aborts and takes the whole crawler down. Honour headed only with a real
// DISPLAY, else force headless. See shared/headless.ts for the incident context.
const _headless = resolveHeadless(process.env["CRAWLER_HEADLESS"], process.env["DISPLAY"]);

// Notification-silence window (days). Default 3 (not 2): this clinic is closed
// Sundays + takes public holidays, and sends only fire on days with new/returning
// patients — so a legit "last success Fri/Sat → next Mon" gap can exceed 48h with
// nobody at fault. 3 days clears a normal weekend/holiday without muting a genuinely
// starved pipeline (crawler → workflow → Zalo). Guarded: garbage / 0 / negative
// would otherwise silently disable the alert (NaN comparisons are always false), so
// fall back to the default rather than let a typo mute the monitor.
const _notifySilenceDays = ((): number => {
  const n = Number(optional("HEALTHCHECK_NOTIFY_SILENCE_DAYS", "3"));
  return Number.isFinite(n) && n > 0 ? n : 3;
})();

// Silent-empty-crawl window (hours): alert if no NEW prescription row has been
// inserted in this long. Default 72h is conservative on purpose — this clinic's real
// schedule (working_hours: Mon–Fri 16:30–19:00, Sat 09:00–12:00, Sun closed) makes a
// shorter window false-page across a normal weekend (Sat noon → Mon reopen is ~52h with
// zero new rows; a quiet Saturday ~70h). Same NaN/0/negative guard as above.
const _prescriptionSilenceHours = ((): number => {
  const n = Number(optional("HEALTHCHECK_PRESCRIPTION_SILENCE_HOURS", "72"));
  return Number.isFinite(n) && n > 0 ? n : 72;
})();

// Structured-logger file rotation (shared/logger.ts). Guarded like the values
// above so a garbage / 0 / negative override can never disable rotation or wipe
// the archive count — fall back to the defaults instead.
const _logMaxBytes = ((): number => {
  const n = Number(optional("LOG_MAX_BYTES", String(10 * 1024 * 1024))); // 10 MB
  return Number.isFinite(n) && n > 0 ? n : 10 * 1024 * 1024;
})();
const _logKeepFiles = ((): number => {
  const n = Number(optional("LOG_KEEP_FILES", "5"));
  return Number.isInteger(n) && n > 0 ? n : 5;
})();

// ── Zalo admin allowlist (SECRET / PII) ──────────────────────────────────────
// OA-scoped recipient UIDs are patient-facing PII and MUST NOT be committed to
// this public repo. They arrive as a single-line JSON array via the
// ZALO_ADMIN_ALLOWLIST env var, injected in-memory by `sops exec-env` in prod
// (never written to disk). Parsed + validated here field-by-field — no `as` on
// external data. Any malformed input (bad JSON, non-array, bad entry) degrades to
// an EMPTY allowlist rather than crashing boot or sending to a wrong UID. An empty
// allowlist is a valid state: activeAdmins() → [] → the admin fan-out is skipped.
export interface ZaloAdminEntry {
  name:                  string;
  uid:                   string;
  oaId:                  string;
  receivesNotifications: boolean;
}

// Type guard following the repo's safe-parse idiom (see index-api.ts isWorkingHours /
// vietmis-http loadCachedCookies): validate an `unknown` field-by-field, never `as`
// the whole external value into the target type.
function isZaloAdminEntry(v: unknown): v is ZaloAdminEntry {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>; // localized narrow for indexing only (repo idiom)
  return (
    typeof r["name"] === "string" && r["name"].trim() !== "" &&
    typeof r["uid"]  === "string" && /^\d{10,20}$/.test(r["uid"]) &&
    typeof r["oaId"] === "string" && /^\d{10,20}$/.test(r["oaId"]) &&
    typeof r["receivesNotifications"] === "boolean"
  );
}

/**
 * Parse the ZALO_ADMIN_ALLOWLIST env var (single-line JSON array) into a validated
 * allowlist. Pure — unit-tested in tests/unit/shared/parse-zalo-admins.test.ts.
 * Malformed input (bad JSON, non-array) → []; individual malformed entries are
 * dropped by the .filter guard. Never throws at import time.
 */
export function parseZaloAdmins(raw: string | undefined): ZaloAdminEntry[] {
  if (raw === undefined || raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(isZaloAdminEntry);
}

const _zaloAdmins = parseZaloAdmins(process.env["ZALO_ADMIN_ALLOWLIST"]);

export const config = {
  app: {
    port: Number(optional("PORT", "3000")),
    nodeEnv,
    isDev: nodeEnv === "development",
    isProd: nodeEnv === "production",
    buildMode: _buildMode,
    isDebugBuild: _isDebugBuild,
  },

  // Debug send-reroute (SAFETY GATE). Populated ONLY in debug build — in release (always
  // under NODE_ENV=production) every override null + zaloSendEnabled false, env vars not
  // even read → stray NOTIFY_OVERRIDE_* / DEBUG_ZALO_SEND in non-prod release env inert
  // (under NODE_ENV=production assertNoDebugEnvInProd already threw). Consumed by
  // services/delivery/debug-deliver.ts at single send seam:
  //   - zaloSendEnabled false (default) → debug build LOGS intended send, NO network call;
  //   - zaloSendEnabled true → send goes out but DEST REPLACED by override → cloned-prod DB
  //     exercised, never reaches real patient. Never affects release, never touches DB row —
  //     outbox_messages always persists original recipient.
  debug: {
    notifyOverrideZaloId: _isDebugBuild ? (process.env["NOTIFY_OVERRIDE_ZALO_ID"]?.trim() || null) : null,
    notifyOverridePhone:  _isDebugBuild ? (process.env["NOTIFY_OVERRIDE_PHONE"]?.trim()  || null) : null,
    notifyOverrideEmail:  _isDebugBuild ? (process.env["NOTIFY_OVERRIDE_EMAIL"]?.trim()  || null) : null,
    // Debug-only "actually send" switch. Default false: debug build logs + skips network.
    // Honoured only in debug build; false every release build.
    zaloSendEnabled:      _isDebugBuild ? (process.env["DEBUG_ZALO_SEND"] === "true") : false,
  },

  // Structured-logger file rotation (shared/logger.ts). app.log rolls at maxBytes,
  // keeping keepFiles archives (app.log.1 … app.log.<keepFiles>).
  logging: {
    maxBytes:  _logMaxBytes,
    keepFiles: _logKeepFiles,
  },

  db: {
    host:     optional("DB_HOST", "localhost"),
    port:     Number(optional("DB_PORT", "5432")),
    name:     optional("DB_NAME", "clinic"),
    user:     optional("DB_USER", "clinic_user"),
    password: () => required("DB_PASSWORD"),  // lazy — throws only when DB is used
    apiPassword: () => optional("DB_API_PASSWORD", ""),  // reader user — empty = skip creation
  },

  nocodb: {
    url:           optional("NOCODB_URL", "http://localhost:8010"),
    adminEmail:    () => required("ADMIN_USER"),
    adminPassword: () => required("ADMIN_PASSWORD"),
  },

  redis: {
    url: optional("REDIS_URL", "redis://localhost:6379"),
  },

  vietmis: {
    baseUrl:     optional("VIETMIS_BASE_URL", "https://clinic.vietmis.vn"),
    username:    () => required("VIETMIS_USER"),   // lazy — only throws when crawler runs
    password:    () => required("VIETMIS_PASS"),
    sessionFile: optional("VIETMIS_SESSION_FILE", ".vietmis-session.json"),
    headless:    _headless.headless,
    // True when CRAWLER_HEADLESS=false was set but no DISPLAY exists, so we
    // overrode to headless. browser.ts logs a one-line warning when this is set.
    headlessForced: _headless.forced,
  },

  minio: {
    endpoint:   optional("MINIO_ENDPOINT",  "http://localhost:9000"),
    accessKey:  optional("MINIO_ROOT_USER", "minioadmin"),
    secretKey:  () => optional("MINIO_ROOT_PASSWORD", "minioadmin"),
    bucket:     optional("MINIO_BUCKET",    "clinic"),
    publicBase: optional("MINIO_PUBLIC_BASE", "http://localhost:9000/clinic"),
  },

  cache: {
    dir: optional("CACHE_DIR", ".cache"),  // mount as Docker volume for persistence
  },

  // Fixed file paths baked into every container image.
  // Centralised here so __dirname arithmetic lives in one place — the
  // number of ".." levels depends on where config.ts sits in dist/, and
  // getting it wrong in each consumer caused the seed-data.json bug.
  paths: {
    seedFile: resolve(__dirname, "../../config/seed-data.json"),
  },

  zalo: {
    appId:       () => required("ZALO_APP_ID"),
    secretKey:   () => required("ZALO_SECRET_KEY"),
    oaId:        () => required("ZALO_OA_ID"),
    // OA-scoped admin recipient allowlist (SECRET/PII). Parsed once at boot from
    // ZALO_ADMIN_ALLOWLIST (single-line JSON). Empty when unset. See parseZaloAdmins.
    admins:      _zaloAdmins,
    apiBase:     optional("ZALO_API_BASE", "https://openapi.zalo.me"),
    zbsApiBase:  optional("ZALO_ZBS_API_BASE", "https://business.openapi.zalo.me"),
    secretsDir:  optional("ZALO_SECRETS_DIR", resolve(__dirname, "../../../.secrets")),
    // Only the scheduler container should be allowed to rotate the refresh_token.
    // The refresh_token is single-use on Zalo's side — a failed write after a
    // successful OAuth call burns it permanently. Other services read-only.
    canRefreshTokens: optional("ZALO_CAN_REFRESH_TOKENS", "false") === "true",
    // Transient send failures (missing/unwritten token file, network blips, or a
    // retryable ZaloApiError — auth/rate_limit/server) are retried up to this many
    // times before the workflow event is marked terminally 'failed'. Stops a
    // boot-ordering blip (token file not yet written after a host migration) from
    // permanently killing a send.
    sendMaxAttempts: Number(optional("ZALO_SEND_MAX_ATTEMPTS", "5")),
    // Hard ceiling (ms) on the TOTAL wall-clock the delivery worker waits for ONE
    // outbox row's send — the whole deliver() including the client's internal
    // auth-retry. On timeout the row is treated as a RETRYABLE failure (backs off),
    // never 'sent'. This bounds the claim-lease invariant asserted at scheduler
    // startup: batchSize × sendTimeoutMs + margin MUST stay < claimTtlMinutes×60000
    // so the reaper can never reclaim a row a live worker is still sending. Default
    // 20000 with batchSize=20 → 400s worst case, well under the 600s (10-min) lease.
    // See services/delivery/worker.ts assertClaimLeaseInvariant().
    sendTimeoutMs: Number(optional("ZALO_SEND_TIMEOUT_MS", "20000")),
  },

  // Transactional outbox (services/delivery + shared/db/outbox.ts). The delivery
  // worker drains outbox_messages on an interval; the reaper resets rows a crashed
  // worker left 'claimed'. Retry/backoff/dead-letter live ONLY here (single retry
  // stack) — patient_workflow_events carry none.
  outbox: {
    // How often the worker drains the queue. Sub-minute so a fresh 'pending' row (enqueued
    // by a producer) is delivered within seconds at this clinic's volume.
    workerIntervalMs: Number(optional("OUTBOX_WORKER_INTERVAL_MS", "15000")),
    // Rows claimed per tick (FOR UPDATE SKIP LOCKED LIMIT).
    batchSize: Number(optional("OUTBOX_BATCH_SIZE", "20")),
    // A row 'claimed' longer than this (worker crashed mid-send) is reaped → 'pending'.
    claimTtlMinutes: Number(optional("OUTBOX_CLAIM_TTL_MINUTES", "10")),
    // How often the reaper runs.
    reaperIntervalMs: Number(optional("OUTBOX_REAPER_INTERVAL_MS", "60000")),
    // Attempts ceiling before a retryable failure dead-letters. Reuses the existing
    // send-attempts semantics (config.zalo.sendMaxAttempts default 5).
    maxAttempts: Number(optional("OUTBOX_MAX_ATTEMPTS", "5")),
    // Bounded exponential backoff: min(baseMs * 2^(attempts-1), capMs) + jitter.
    backoffBaseMs: Number(optional("OUTBOX_BACKOFF_BASE_MS", "60000")),   // 1 min
    backoffCapMs: Number(optional("OUTBOX_BACKOFF_CAP_MS", "3600000")),   // 1 h
  },

  // Watermark-bounded delivery reconciler (services/delivery/reconciler.ts, cron-reconciler
  // every 30 min). Derives MISSING prescription_delivery events from persisted DB state and
  // re-drives recently-failed events. Bounded by reconcile_watermark, which is seeded to the
  // DEPLOY timestamp so the FIRST pass can never backfill historical prescriptions (the guard
  // against a day-one mass notification).
  //
  // RETENTION FLOOR (NOTE-7): outbox_messages + patient_workflow_events retention MUST exceed
  // the re-examination window = safetyLapMs + the 30-min cadence + failedLookbackDays. A prune
  // that deletes a still-in-window outbox row (or event) lets the reconciler re-derive the
  // intent and RESURRECT an already-sent delivery. See docs/operations/data-retention.md.
  reconciler: {
    // Candidate prescriptions processed per pass (LIMIT on the reconcile scan).
    batchLimit: Number(optional("RECONCILER_BATCH_LIMIT", "200")),
    // Advance the watermark to passStart − this lap so an in-flight boundary upsert (a
    // delivery event created the moment the pass started) is re-examined next pass, not
    // skipped. Default 30 min.
    safetyLapMs: Number(optional("RECONCILER_SAFETY_LAP_MS", String(30 * 60_000))),
    // Re-drive window for failed events: a 'failed' event newer than this is reset to
    // 'pending' for another attempt; older terminal failures are left dead. Default 7 days.
    failedLookbackDays: Number(optional("RECONCILER_FAILED_LOOKBACK_DAYS", "7")),
  },

  // Patient-workflow timing thresholds (services/workflows). All env-tunable so a
  // schedule/policy change needs no code edit — no magic numbers buried in handlers.
  workflows: {
    // A prescription created more than this long ago is "stale": it never sends a
    // late exam-confirm (would confuse the patient). Default 24h.
    staleThresholdMs: Number(optional("WORKFLOW_STALE_THRESHOLD_MS", String(24 * 60 * 60 * 1000))),
    // When the nurse didn't set a revisit date, the exam-confirm still goes out with a
    // +N-day placeholder (ZBS next_date is type 11/DATE, rejects non-dates); no
    // downstream reminder is scheduled (the fallback date is fake). Default 7 days.
    fallbackRevisitDays: Number(optional("WORKFLOW_FALLBACK_REVISIT_DAYS", "7")),
    // The return_reminder fires this long BEFORE the (absolute) revisit date. Default 1 day.
    reminderLeadMs: Number(optional("WORKFLOW_REMINDER_LEAD_MS", String(24 * 60 * 60 * 1000))),
    // The post_checkup follow-up fires this long AFTER the revisit date. Default 3 days.
    postCheckupLeadMs: Number(optional("WORKFLOW_POST_CHECKUP_LEAD_MS", String(3 * 24 * 60 * 60 * 1000))),
  },

  // Reuses the Gmail SMTP already configured for NocoDB invite emails
  // (NC_SMTP_*). Used by the daily health-report alert (services/healthcheck).
  smtp: {
    host: optional("NC_SMTP_HOST", ""),
    port: Number(optional("NC_SMTP_PORT", "465")),
    user: optional("NC_SMTP_USERNAME", ""),
    pass: () => optional("NC_SMTP_PASSWORD", ""),  // lazy — only read when sending
    from: optional("NC_SMTP_FROM", ""),
  },

  // Daily health report + alert email, run inside backend-api (services/healthcheck).
  // Off unless explicitly enabled so dev/test never schedule it or send mail.
  healthcheck: {
    enabled:             optional("HEALTHCHECK_ENABLED", "false") === "true",
    alertEmail:          optional("HEALTHCHECK_ALERT_EMAIL", ""),
    // Alert if NOT a single patient notification (prescription / return-reminder /
    // post-checkup) has sent successfully in this many days — catches a silently
    // starved send pipeline. Default 2 is aggressive: a quiet weekend or a
    // genuinely low-volume stretch can trip it. Raise it if the alert is noisy.
    notifySilenceDays:   _notifySilenceDays,
    // Silent-empty-crawl floor (hours): alert if no NEW prescription row inserted in
    // this window — catches a crawler that runs "green" but returns an empty/drifted
    // list. Env-tunable via HEALTHCHECK_PRESCRIPTION_SILENCE_HOURS; raise during
    // multi-day clinic closures (e.g. Tet) to avoid a (deduped) false page.
    prescriptionSilenceHours: _prescriptionSilenceHours,
    // Outbox messages dead-lettered in 24h at/above this = the delivery worker is
    // permanently failing sends (bad token/billing/template) — page. Default 1 (any
    // dead-letter is worth a look). Operator-tunable to quiet a known bad batch.
    outboxDeadLetterDown: Number(optional("HEALTHCHECK_OUTBOX_DEADLETTER_DOWN", "1")),
    // How often the health job runs. Was daily; now near-real-time so critical
    // conditions (Zalo billing down, token refresh failing/stale, a service down)
    // page within one interval. Deduped via the alert_state table so an ongoing
    // incident never re-emails every run — see services/healthcheck/alert-state.ts.
    // Set the Healthchecks.io monitor period to ~2× this interval.
    cron:                optional("HEALTHCHECK_CRON", "*/15 * * * *"),
    // While a check stays down, re-send its alert at most once per this many hours.
    alertRepeatHours:    Number(optional("HEALTHCHECK_ALERT_REPEAT_HOURS", "6")),
    // Healthchecks.io dead-man's-switch — pinged on every completed run. Empty = disabled.
    pingUrl:             optional("HEALTHCHECK_PING_URL", ""),
    // Internal probe targets (container DNS on prodnet). Defaults match docker-compose.prod.yml.
    schedulerHealthUrl:  optional("HEALTHCHECK_SCHEDULER_URL", "http://backend-scheduler:3001/health"),
    minioHealthUrl:      optional("HEALTHCHECK_MINIO_URL", "http://minio:9000/minio/health/live"),
    nocodbHealthUrl:     optional("HEALTHCHECK_NOCODB_URL", "http://nocodb:8080/api/v1/health"),
    // Filesystem the disk-usage probe watches (statfs). Default "/" — inside
    // backend-api that is the overlay root, which on clinic-0's single-disk Docker
    // setup reflects the host's underlying disk, so it's a good proxy for a
    // full-VM disk (the single-VM's likeliest total-outage cause). Point it at a
    // dedicated data-mount path via the env var if the data volume lives elsewhere.
    diskPath:            optional("HEALTHCHECK_DISK_PATH", "/"),
  },

  // Daily business digest (Phase E monitor). A SEPARATE email from the critical
  // health alert loop: new-patient trend, yesterday's message outcomes, per-job
  // health, workflow backlog — over the SQL metric views (services/healthcheck/
  // metrics.ts). Off unless explicitly enabled so dev/test never schedule it or
  // send mail, exactly like HEALTHCHECK_ENABLED gates the alert loop. Reuses the
  // same SMTP transport + HEALTHCHECK_ALERT_EMAIL recipient.
  monitor: {
    digestEnabled: optional("MONITOR_DIGEST_ENABLED", "false") === "true",
    // Default 00:00 UTC = 07:00 VN (containers run UTC). Redeploy to change.
    digestCron:    optional("MONITOR_DIGEST_CRON", "0 0 * * *"),
  },
} as const;
