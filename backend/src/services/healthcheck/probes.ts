/**
 * services/healthcheck/probes.ts — Impure collectors for the daily health report.
 *
 * Gathers the live snapshot that report.ts classifies:
 *   - service liveness  (probe each container over the internal Docker network)
 *   - crawler freshness (last incremental-refresh run from scheduler_run_log)
 *   - Zalo 24h outcome  (done vs failed messaging events) + token expiry
 *   - scheduler uptime  (from its /health — feeds the daily-reset check)
 *
 * Only imports shared/ helpers — never services/scheduler or services/workflows —
 * so backend-api stays decoupled from the scheduler it observes.
 */

import { statfs } from "node:fs/promises";
import Redis from "ioredis";
import { query } from "../../db/client";
import { getLastSuccessfulJobRun } from "../../shared/db/scheduler-log";
import { getTokenExpiry } from "../../shared/zalo/auth";
import type { JobName } from "../../shared/schema";
import type { HealthInput, ServiceProbe, VietmisLoginInput, ZaloRefreshInput } from "./report";

const PROBE_TIMEOUT_MS = 5_000;

// The three messaging event types that actually carry outbound Zalo sends.
// NOTE: the schema.sql / schema.ts comments say "appointment_reminder" — that is
// stale; the live code emits "return_reminder" (see handle-return-reminder.ts).
const MESSAGING_EVENT_TYPES = ["prescription_delivery", "return_reminder", "post_checkup"] as const;

// ── Low-level probes ────────────────────────────────────────────────────────

/** GET a health URL; up = reachable with a 2xx response within the timeout. */
export async function probeHttp(url: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Postgres up = a trivial SELECT succeeds. */
export async function probePostgres(): Promise<boolean> {
  try {
    await query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

/** Redis up = a fresh short-lived connection answers PING with PONG. */
export async function probeRedis(url: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  const client = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: timeoutMs,
  });
  // Swallow connection errors here (we report them as `up: false`); without this
  // ioredis logs "Unhandled error event" — noisy during the very redis-down case
  // we're probing for.
  client.on("error", () => {});
  try {
    await client.connect();
    const pong = await client.ping();
    return pong === "PONG";
  } catch {
    return false;
  } finally {
    client.disconnect();
  }
}

function numberProp(obj: unknown, key: string): number | null {
  if (typeof obj !== "object" || obj === null) return null;
  const v = (obj as Record<string, unknown>)[key];
  return typeof v === "number" ? v : null;
}

/**
 * Probe the scheduler's /health once and read both liveness and uptime from the
 * single response. `uptimeSeconds` feeds the daily-reset check; null when the
 * scheduler is unreachable (the service:scheduler probe then reports it down).
 */
export async function probeScheduler(
  healthUrl: string,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ up: boolean; uptimeSeconds: number | null }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(healthUrl, { signal: ctrl.signal });
    if (!res.ok) return { up: false, uptimeSeconds: null };
    const body: unknown = await res.json();
    return { up: true, uptimeSeconds: numberProp(body, "uptimeSeconds") };
  } catch {
    return { up: false, uptimeSeconds: null };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Used-disk percentage of the filesystem containing `path`, via fs.promises.statfs
 * (Node 20). used% = (blocks − bavail) / blocks × 100 — bavail (free to an
 * unprivileged user), not bfree, so the number matches what `df` reports. Returns
 * null on any failure (statfs unsupported on the platform, path missing, empty
 * filesystem) so a missing signal degrades to a warn in the classifier, never a
 * false page. Never throws.
 */
export async function getDiskUsagePercent(path: string): Promise<number | null> {
  try {
    const fs = await statfs(path);
    if (!Number.isFinite(fs.blocks) || fs.blocks <= 0) return null;
    const used = ((fs.blocks - fs.bavail) / fs.blocks) * 100;
    // Guard corrupted statfs (bavail NaN, negative, or > blocks): an out-of-range
    // percentage would misclassify as "ok" and hide a full disk. Degrade to null
    // (→ warn "unknown"), never a false ok.
    if (!Number.isFinite(used) || used < 0 || used > 100) return null;
    return used;
  } catch {
    return null;
  }
}

// ── SQL collectors ──────────────────────────────────────────────────────────

/** Start time (ms) of the last *successful* incremental-refresh run; null = never succeeded.
 *  Success-only so a crawler that runs every tick but fails every time (the headed-browser
 *  outage) does not read as fresh. */
export async function getCrawlerLastSuccessMs(): Promise<number | null> {
  const last = await getLastSuccessfulJobRun("cron-incremental-prescription-refresh");
  return last ? last.started_at.getTime() : null;
}

/** Epoch ms of the last *successful* patient notification (any messaging event type);
 *  null = none ever sent. Drives the notification-silence alert. */
export async function getLastNotificationSuccessMs(): Promise<number | null> {
  // EXTRACT(EPOCH …) comes back as a JS number (float8) or a string (numeric)
  // depending on the pg version; Number() normalises both. MAX over zero rows is
  // NULL → no successful send yet.
  const res = await query<{ last_ms: string | number | null }>(
    `SELECT EXTRACT(EPOCH FROM MAX(COALESCE(executed_at, created_at))) * 1000 AS last_ms
       FROM patient_workflow_events
      WHERE event_type = ANY($1)
        AND status = 'done'`,
    [MESSAGING_EVENT_TYPES],
  );
  const raw = res.rows[0]?.last_ms;
  return raw !== null && raw !== undefined ? Number(raw) : null;
}

export interface Zalo24hCounts {
  delivered: number;
  failed: number;
}

/** Count messaging-event outcomes created in the last 24h: done vs failed. */
export async function getZalo24hCounts(): Promise<Zalo24hCounts> {
  const res = await query<{ status: string; count: number }>(
    `SELECT status, COUNT(*)::int AS count
       FROM patient_workflow_events
      WHERE event_type = ANY($1)
        AND created_at > NOW() - INTERVAL '24 hours'
      GROUP BY status`,
    [MESSAGING_EVENT_TYPES],
  );
  let delivered = 0;
  let failed = 0;
  for (const row of res.rows) {
    if (row.status === "done") delivered = Number(row.count);
    else if (row.status === "failed") failed = Number(row.count);
  }
  return { delivered, failed };
}

/** Zalo token expiry epoch ms, or null when no token file exists. */
export async function getTokenExpiryMs(): Promise<number | null> {
  const expiry = await getTokenExpiry();
  return expiry ? expiry.getTime() : null;
}

// ZBS/OA billing error codes: a message this template send could not be charged.
// -137 ZBS charge failure, -115 ZBS out of balance, -126 out of quota (dev mode),
// -320/-321 Zalo Cloud Account payment issues. Persisted on failed events by
// recordSendFailure → lets the report distinguish "billing down" from a generic
// send failure (the fail-rate check can't). Kept in sync with errors.ts categories.
const ZBS_PAYMENT_CODES = [-137, -115, -126, -321, -320];

export interface ZaloPaymentInput {
  /** Failed messaging events in the last 24h whose error_code is a payment code. */
  count: number;
  /** Most recent such error message, for the alert body; null when none. */
  lastDetail: string | null;
}

// error_code is persisted as a JSON number, so `payload->>'error_code'` reads back
// as text — compare against text codes to avoid a ::int cast in the WHERE clause
// (Postgres may evaluate the cast before the filter and error on legacy/odd rows).
const ZBS_PAYMENT_CODES_TEXT = ZBS_PAYMENT_CODES.map(String);

/** Count Zalo billing/charge failures (by persisted error_code) in the last 24h. */
export async function getZaloPaymentFailures24h(): Promise<ZaloPaymentInput> {
  const res = await query<{ count: number; last_detail: string | null }>(
    `SELECT COUNT(*)::int AS count,
            (ARRAY_AGG(payload->>'error' ORDER BY created_at DESC))[1] AS last_detail
       FROM patient_workflow_events
      WHERE event_type = ANY($1)
        AND status = 'failed'
        AND created_at > NOW() - INTERVAL '24 hours'
        AND payload->>'error_code' = ANY($2)`,
    [MESSAGING_EVENT_TYPES, ZBS_PAYMENT_CODES_TEXT],
  );
  const row = res.rows[0];
  return { count: row?.count ?? 0, lastDetail: row?.last_detail ?? null };
}

/**
 * Health of the every-4h `cron-zalo-token-refresh` job from scheduler_run_log:
 * the last *successful* run and whether the most recent run errored. Drives the
 * zalo-token check — expiry alone can't tell a healthy 25h token from a failing
 * refresh (a healthy token is always ~21–25h out). See report.ts.
 */
export async function getZaloRefreshStatus(): Promise<ZaloRefreshInput> {
  const res = await query<{
    last_success_at: Date | null;
    latest_ok: boolean | null;
    latest_error: string | null;
  }>(
    `SELECT
        MAX(started_at) FILTER (WHERE ok)                   AS last_success_at,
        (ARRAY_AGG(ok        ORDER BY started_at DESC))[1]  AS latest_ok,
        (ARRAY_AGG(error_msg ORDER BY started_at DESC))[1]  AS latest_error
       FROM scheduler_run_log
      WHERE job_name = $1`,
    ["cron-zalo-token-refresh"],
  );
  const row = res.rows[0];
  // Aggregating over zero rows still returns a single all-null row → no history yet.
  if (!row || row.latest_ok === null) {
    return { lastSuccessAtMs: null, latestRunFailed: false, latestError: null };
  }
  return {
    lastSuccessAtMs: row.last_success_at ? row.last_success_at.getTime() : null,
    latestRunFailed: row.latest_ok === false,
    latestError: row.latest_ok === false ? row.latest_error : null,
  };
}

// The 5-min crawler heartbeat — the job the crash-loop + login probes read from.
const CRAWLER_INCREMENTAL_JOB: JobName = "cron-incremental-prescription-refresh";
// Cap how many recent rows the streak probes scan: this job writes ~288 run-log
// rows/day, so bound the read with a subquery LIMIT (srl_job_started_idx makes it
// cheap). Well above any consecutive-failure threshold we'd ever check.
const RECENT_RUN_SCAN_LIMIT = 50;

/**
 * Epoch ms of the most recently *inserted* prescription row
 * (`vietmis_prescriptions.first_synced_at`). first_synced_at is set to NOW() on INSERT and is
 * NOT in the upsert's ON CONFLICT DO UPDATE set (only last_synced_at is), so it advances only
 * when a brand-new prescription lands — exactly the "did any NEW prescription arrive?" signal.
 * null = the table is empty (fresh deploy). Drives the silent-empty-crawl (prescription-inflow)
 * check.
 */
export async function getPrescriptionLastInsertMs(): Promise<number | null> {
  // EXTRACT(EPOCH …) comes back as number (float8) or string (numeric) across pg versions;
  // Number() normalises both. MAX over zero rows is NULL → no prescriptions yet.
  const res = await query<{ last_ms: string | number | null }>(
    `SELECT EXTRACT(EPOCH FROM MAX(first_synced_at)) * 1000 AS last_ms
       FROM vietmis_prescriptions`,
  );
  const raw = res.rows[0]?.last_ms;
  return raw !== null && raw !== undefined ? Number(raw) : null;
}

/**
 * Count consecutive most-recent `cron-incremental-prescription-refresh` runs that failed,
 * counting back from the newest and stopping at the first `ok = true`. Drives the
 * crawler-crash-loop check (repeated crashes, distinct from the staleness/freshness check).
 */
export async function getCrawlerConsecutiveFailures(): Promise<number> {
  const res = await query<{ oks: boolean[] | null }>(
    `SELECT ARRAY_AGG(ok ORDER BY started_at DESC) AS oks
       FROM (
         SELECT ok, started_at
           FROM scheduler_run_log
          WHERE job_name = $1
          ORDER BY started_at DESC
          LIMIT $2
       ) recent`,
    [CRAWLER_INCREMENTAL_JOB, RECENT_RUN_SCAN_LIMIT],
  );
  const oks = res.rows[0]?.oks ?? [];
  let count = 0;
  for (const ok of oks) {
    if (ok === false) count++;
    else break; // first success ends the failure streak
  }
  return count;
}

// error_msg substrings that mark a *login-distinct* crawler failure (vs a generic
// scrape/selector/network failure). Both login paths produce these:
//   - Playwright   (vietmis-crawler/auth.ts): "could not find login page" (login page
//     not reachable) and "vietmis login failed" (credentials rejected — the site is
//     still serving the login page after a submit).
//   - vietmis-http (errors.ts / http-login.ts / session.ts / http-client.ts): the typed
//     VietmisAuthError messages — "login rejected", "login form not found",
//     "headless login …", "login page returned …".
// NOTE: a checkLoggedIn false-negative (off the login page but the logged-in selector
// didn't match) is deliberately NOT a marker — auth.ts stays non-fatal there so stale
// selectors don't page; only confirmed credential rejection throws "vietmis login failed".
const LOGIN_FAILURE_MARKERS = [
  "login rejected",
  "login form not found",
  "could not find login page",
  "headless login",
  "login page returned",
  "vietmis login failed",
] as const;

function isLoginFailureMessage(msg: string | null): boolean {
  if (!msg) return false;
  const lower = msg.toLowerCase();
  return LOGIN_FAILURE_MARKERS.some((m) => lower.includes(m));
}

/**
 * Count consecutive most-recent incremental-refresh runs that failed with a login-distinct
 * error, counting back from the newest and stopping at the first run that is a success OR a
 * non-login failure (either resets the streak). Drives the vietmis-login check — its own
 * check_name so the alert says "login broken", not "crawl broken".
 */
export async function getVietmisLoginStatus(): Promise<VietmisLoginInput> {
  const res = await query<{ ok: boolean; error_msg: string | null }>(
    `SELECT ok, error_msg
       FROM scheduler_run_log
      WHERE job_name = $1
      ORDER BY started_at DESC
      LIMIT $2`,
    [CRAWLER_INCREMENTAL_JOB, RECENT_RUN_SCAN_LIMIT],
  );
  let consecutive = 0;
  let lastDetail: string | null = null;
  for (const row of res.rows) {
    const isLoginFail = row.ok === false && isLoginFailureMessage(row.error_msg);
    if (!isLoginFail) break; // a success or a non-login failure ends the login streak
    if (lastDetail === null) lastDetail = row.error_msg;
    consecutive++;
  }
  return { consecutiveLoginFailures: consecutive, lastDetail };
}

/**
 * Count outbox messages dead-lettered (status='dead') in the last 24h. Drives the
 * outbox-deadletter health dimension — the durable "an outbound send permanently
 * failed" signal after the outbox cutover. outbox_status_idx (status, created_at)
 * makes this cheap.
 */
export async function getOutboxDeadLetterCount24h(): Promise<number> {
  const res = await query<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM outbox_messages
      WHERE status = 'dead'
        AND created_at > now() - interval '24 hours'`,
  );
  return res.rows[0]?.count ?? 0;
}

// ── Orchestration ───────────────────────────────────────────────────────────

export interface ProbeTargets {
  schedulerHealthUrl: string; // http://backend-scheduler:3001/health
  minioHealthUrl: string;     // http://minio:9000/minio/health/live
  nocodbHealthUrl: string;    // http://nocodb:8080/api/v1/health
  apiHealthUrl: string;       // http://localhost:<port>/health (self)
  redisUrl: string;
  diskPath: string;           // filesystem the disk-usage probe watches (statfs)
}

/**
 * Assemble the full HealthInput. Every probe/collector is INDEPENDENT and runs
 * concurrently in a single Promise.all: the low-level probes never reject (each
 * try/catch → false/null internally) and every SQL collector is wrapped in
 * `.catch(fallback)`, so no single failing/slow check can block or abort the
 * others (the batch is bounded by the slowest probe's timeout, not the sum). One
 * dead dependency degrades to its own "down"/null slice — never a total outage.
 */
export async function collectHealthInput(targets: ProbeTargets): Promise<HealthInput> {
  const nowMs = Date.now();

  const [dbUp, redisUp, minioUp, nocodbUp, apiUp, scheduler, diskUsedPercent] = await Promise.all([
    // ── service probes (self-guarding, never throw) ──
    probePostgres(),
    probeRedis(targets.redisUrl),
    probeHttp(targets.minioHealthUrl),
    probeHttp(targets.nocodbHealthUrl),
    probeHttp(targets.apiHealthUrl),
    probeScheduler(targets.schedulerHealthUrl),
    getDiskUsagePercent(targets.diskPath).catch(() => null),
  ]);

  const [
    lastSuccessStartedAtMs,
    notifyLastSuccessMs,
    zalo,
    tokenExpiresAtMs,
    refresh,
    payment,
    prescriptionLastInsertMs,
    crawlerConsecutiveFailures,
    vietmisLogin,
    outboxDeadLetter24h,
  ] = await Promise.all([
    // ── SQL collectors (each isolated with .catch → fallback) ──
    //
    // FAIL-LOUD (BUG #5): the five *failure-signal* collectors below read
    // scheduler_run_log / patient_workflow_events / outbox_messages — NOT the trivial
    // `SELECT 1` of probePostgres. A partial DB degradation (corrupt index, statement
    // timeout, lock, permission drift) can throw these while SELECT 1 still succeeds.
    // Their catch MUST yield the `null` sentinel — which report.ts classifies as
    // `down` (health unknown → alert) — NOT the healthy default (0 / false), which
    // would let a broken, unmonitorable pipeline read as healthy. The freshness /
    // positive-signal collectors keep their null=no-history-yet meaning.
    getCrawlerLastSuccessMs().catch(() => null),
    getLastNotificationSuccessMs().catch(() => null),
    getZalo24hCounts().catch((): null => null), // null = counts unknown → delivery down
    getTokenExpiryMs().catch(() => null),
    getZaloRefreshStatus().catch((): null => null), // null = refresh unknown → token down
    getZaloPaymentFailures24h().catch((): ZaloPaymentInput => ({ count: 0, lastDetail: null })),
    getPrescriptionLastInsertMs().catch(() => null),
    getCrawlerConsecutiveFailures().catch((): null => null), // null = crash-loop unknown → down
    getVietmisLoginStatus().catch((): null => null), // null = login signal unknown → down
    getOutboxDeadLetterCount24h().catch((): null => null), // null = dead-letter unknown → down
  ]);

  const services: ServiceProbe[] = [
    { name: "db", up: dbUp },
    { name: "redis", up: redisUp },
    { name: "minio", up: minioUp },
    { name: "nocodb", up: nocodbUp },
    { name: "api", up: apiUp },
    { name: "scheduler", up: scheduler.up },
  ];

  return {
    nowMs,
    services,
    crawler: { lastSuccessStartedAtMs, consecutiveFailures: crawlerConsecutiveFailures },
    prescriptions: { lastInsertAtMs: prescriptionLastInsertMs },
    notify: { lastSuccessfulSendAtMs: notifyLastSuccessMs },
    zalo: {
      // null (collector threw) propagates as the fail-loud sentinel; otherwise the counts.
      delivered24h: zalo === null ? null : zalo.delivered,
      failed24h: zalo === null ? null : zalo.failed,
      tokenExpiresAtMs,
      refresh,
      payment,
    },
    vietmisLogin,
    outbox: { deadLetter24h: outboxDeadLetter24h },
    schedulerUptimeSeconds: scheduler.uptimeSeconds,
    diskUsedPercent,
  };
}
