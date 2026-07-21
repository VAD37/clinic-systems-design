/**
 * services/healthcheck/report.ts — Pure decision logic for the daily health
 * report (GET /health/report + the 07:00 VN alert job in index-api.ts).
 *
 * Given an already-collected snapshot (services probed, crawler age, 24h Zalo
 * counts, scheduler uptime), classify each dimension and decide whether to email.
 *
 * Severity ladder:
 *   ok   — healthy.
 *   warn — worth knowing, NOT worth an email (e.g. token 36h out). Shown in the
 *          /health/report JSON, never alerted on. Keeps the inbox quiet.
 *   down — serious, needs a human. These (and only these) become `alerts` and
 *          trigger the email. This is the "only alert when seriously broke" rule.
 *
 * Keep this pure — collectors in probes.ts supply the live values so this stays
 * unit-testable, exactly like services/scheduler/liveness.ts.
 */

export type Severity = "ok" | "warn" | "down";

export interface HealthCheck {
  name: string;
  severity: Severity;
  detail: string;
}

export interface HealthReport {
  /** True when nothing is `down`. */
  healthy: boolean;
  /** One human-readable line per `down` check — the email body. */
  alerts: string[];
  /** Every check, including `ok`/`warn` — the /health/report JSON board. */
  checks: HealthCheck[];
}

export interface ServiceProbe {
  name: string;
  up: boolean;
}

/** Health of the every-4h `cron-zalo-token-refresh` job (from scheduler_run_log). */
export interface ZaloRefreshInput {
  /** Start (ms) of the most recent *successful* refresh; null = never succeeded / no history. */
  lastSuccessAtMs: number | null;
  /** True when the most recent refresh run errored (ok = false). */
  latestRunFailed: boolean;
  /** error_msg of that most recent failed run, for the alert body; null otherwise. */
  latestError: string | null;
}

export interface HealthInput {
  nowMs: number;
  /** One per container/service probed over the internal network. */
  services: ServiceProbe[];
  /** Start (ms) of the last *successful* incremental refresh; null = never succeeded.
   *  Keyed off success (not any run) so a crawler that runs but fails every time —
   *  the headed-browser incident — can't read as fresh. */
  crawler: { lastSuccessStartedAtMs: number | null };
  /** Patient-notification activity: start (ms) of the last *successful* send. */
  notify: { lastSuccessfulSendAtMs: number | null };
  zalo: {
    delivered24h: number;
    failed24h: number;
    /** Zalo token expiry epoch ms; null = no token file. */
    tokenExpiresAtMs: number | null;
    /** Health of the every-4h token-refresh cron — the real "refresh failing" signal. */
    refresh: ZaloRefreshInput;
    /**
     * Billing/charge failures (-137/-115/…) in the last 24h, by persisted error_code.
     * Optional so older callers/fixtures still compile — absent = treated as none.
     */
    payment?: { count: number; lastDetail: string | null };
  };
  /** backend-scheduler process uptime; null = couldn't reach it (service probe covers that). */
  schedulerUptimeSeconds: number | null;
}

export interface HealthThresholds {
  /** Incremental refresh older than this = crawler wedged. Matches scheduler liveness. */
  crawlerStaleMs: number;
  /** Below this many total sends in 24h, fail-rate is too noisy to judge. */
  zaloMinVolume: number;
  /** Fraction of 24h sends failing that counts as systemic. */
  zaloFailRateDown: number;
  /** No *successful* token refresh within this window = the every-4h cron is failing. */
  tokenRefreshStaleDownMs: number;
  /** No *successful* patient notification within this window = send pipeline starved. */
  notifySilenceDownMs: number;
  /** Backstop: token closer than this to expiry = serious, regardless of cron state. */
  tokenDownMs: number;
  /** Token closer than this (but beyond tokenDownMs) = warning only. */
  tokenWarnMs: number;
  /** Scheduler uptime beyond this = the nightly liveness→autoheal reset never fired. */
  resetMaxUptimeSeconds: number;
}

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export const DEFAULT_THRESHOLDS: HealthThresholds = {
  crawlerStaleMs: 45 * MIN, // same window as services/scheduler/liveness.ts REFRESH_STALE_MS
  zaloMinVolume: 3,
  zaloFailRateDown: 0.5,
  // The access token lives ~25h and is refreshed every 4h, so a HEALTHY token is
  // always ~21–25h out — expiry alone can't distinguish healthy from failing.
  // Key the "refresh is failing" signal off the cron instead: ~2 missed 4h cycles.
  tokenRefreshStaleDownMs: 9 * HOUR,
  // 2 days of zero successful sends → alert. Aggressive on purpose (catches a
  // starved pipeline fast); a quiet weekend can trip it, so it's env-tunable via
  // HEALTHCHECK_NOTIFY_SILENCE_DAYS.
  notifySilenceDownMs: 2 * DAY,
  tokenDownMs: 3 * HOUR,  // backstop only: just above the scheduler's 2h "sends break" line
  tokenWarnMs: 6 * HOUR,
  resetMaxUptimeSeconds: 26 * 3600, // a day's restart + slack
};

function classifyServices(services: ServiceProbe[]): HealthCheck[] {
  return services.map((s) => ({
    name: `service:${s.name}`,
    severity: s.up ? "ok" : "down",
    detail: s.up ? `${s.name} is up` : `${s.name} is DOWN — container not responding`,
  }));
}

function classifyCrawler(lastSuccessStartedAtMs: number | null, nowMs: number, staleMs: number): HealthCheck {
  // Keyed off the last *successful* refresh, so both failure modes are caught:
  // a wedged run (writes no row → time doesn't advance) AND a fast-failing run
  // (writes a failure row every tick but never a success). No success history =
  // boot, covered by the container start_period — treat as ok.
  if (lastSuccessStartedAtMs === null) {
    return { name: "crawler", severity: "ok", detail: "no successful refresh history yet (just started)" };
  }
  const ageMin = Math.round((nowMs - lastSuccessStartedAtMs) / MIN);
  if (nowMs - lastSuccessStartedAtMs > staleMs) {
    return {
      name: "crawler",
      severity: "down",
      detail: `crawler broken — last SUCCESSFUL incremental refresh ${ageMin} min ago (wedged or failing every run)`,
    };
  }
  return { name: "crawler", severity: "ok", detail: `crawler refreshed ${ageMin} min ago` };
}

function classifyNotificationSilence(
  lastSuccessfulSendAtMs: number | null,
  nowMs: number,
  silenceMs: number,
): HealthCheck {
  // No send history at all = a fresh deploy / empty DB, not a proven outage — warn
  // (visible on the board) but don't page. Once anything has sent, a gap longer
  // than the window means the whole pipeline (crawler → workflow → Zalo) is starved.
  if (lastSuccessfulSendAtMs === null) {
    return { name: "notify-activity", severity: "warn", detail: "no successful patient notification on record yet" };
  }
  const age = nowMs - lastSuccessfulSendAtMs;
  if (age > silenceMs) {
    const ageDays = Math.floor(age / DAY);
    return {
      name: "notify-activity",
      severity: "down",
      detail: `no patient notification sent in ${ageDays}d — the send pipeline (crawler → workflow → Zalo) may be broken`,
    };
  }
  // Clamp so clock skew / a future DB timestamp can't print "-2h ago".
  const ageH = Math.max(0, Math.round(age / HOUR));
  return { name: "notify-activity", severity: "ok", detail: `last patient notification ${ageH}h ago` };
}

function classifyZaloToken(
  tokenExpiresAtMs: number | null,
  refresh: ZaloRefreshInput,
  nowMs: number,
  t: HealthThresholds,
): HealthCheck {
  if (tokenExpiresAtMs === null) {
    return { name: "zalo-token", severity: "down", detail: "Zalo token missing — sends will fail" };
  }
  const remainingMs = tokenExpiresAtMs - nowMs;
  const remainingH = Math.round(remainingMs / HOUR);

  // Primary signal: is the every-4h refresh cron actually succeeding? An observed
  // failure (latest run errored) or a stale last-success both mean refresh is
  // broken — alert now, while the 25h access token still has runway. These become
  // `down`, which is what triggers the alert email (see run.ts / shouldAlert).
  if (refresh.latestRunFailed) {
    const why = refresh.latestError ? `: ${refresh.latestError}` : "";
    return {
      name: "zalo-token",
      severity: "down",
      detail: `Zalo token refresh failing${why} — token expires in ${remainingH}h`,
    };
  }
  if (refresh.lastSuccessAtMs !== null && nowMs - refresh.lastSuccessAtMs > t.tokenRefreshStaleDownMs) {
    const ageH = Math.round((nowMs - refresh.lastSuccessAtMs) / HOUR);
    return {
      name: "zalo-token",
      severity: "down",
      detail: `Zalo token refresh stale — last success ${ageH}h ago; token expires in ${remainingH}h`,
    };
  }

  // Backstop: token genuinely near expiry even though the cron looks fine.
  if (remainingMs <= t.tokenDownMs) {
    return { name: "zalo-token", severity: "down", detail: `Zalo token expires in ${remainingH}h — sends will fail soon` };
  }
  if (remainingMs <= t.tokenWarnMs) {
    return { name: "zalo-token", severity: "warn", detail: `Zalo token expires in ${remainingH}h` };
  }
  return { name: "zalo-token", severity: "ok", detail: `Zalo token valid for ${remainingH}h` };
}

function classifyZaloDelivery(delivered: number, failed: number, t: HealthThresholds): HealthCheck {
  const total = delivered + failed;
  if (total < t.zaloMinVolume) {
    return { name: "zalo-delivery", severity: "ok", detail: `only ${total} sends in 24h — too few to judge` };
  }
  const failRate = failed / total;
  if (failRate >= t.zaloFailRateDown) {
    const pct = Math.round(failRate * 100);
    return {
      name: "zalo-delivery",
      severity: "down",
      detail: `${pct}% of Zalo sends failing (${failed}/${total} in 24h) — check billing/topup or token`,
    };
  }
  return { name: "zalo-delivery", severity: "ok", detail: `${delivered}/${total} Zalo sends delivered in 24h` };
}

function classifyZaloPayment(
  payment: { count: number; lastDetail: string | null } | undefined,
): HealthCheck {
  const count = payment?.count ?? 0;
  if (count > 0) {
    const why = payment?.lastDetail ? `: ${payment.lastDetail}` : "";
    return {
      name: "zalo-payment",
      severity: "down",
      detail: `Zalo billing failing — ${count} charge/balance failure(s) in 24h${why} — top up the ZBS account`,
    };
  }
  return { name: "zalo-payment", severity: "ok", detail: "no Zalo billing failures in 24h" };
}

function classifyDailyReset(uptimeSeconds: number, maxSeconds: number): HealthCheck {
  const uptimeH = Math.round(uptimeSeconds / 3600);
  if (uptimeSeconds > maxSeconds) {
    return {
      name: "daily-reset",
      severity: "down",
      detail: `scheduler up ${uptimeH}h — nightly hard reset (liveness→autoheal) not firing`,
    };
  }
  return { name: "daily-reset", severity: "ok", detail: `scheduler up ${uptimeH}h` };
}

export function buildHealthReport(
  input: HealthInput,
  t: HealthThresholds = DEFAULT_THRESHOLDS,
): HealthReport {
  const checks: HealthCheck[] = [
    ...classifyServices(input.services),
    classifyCrawler(input.crawler.lastSuccessStartedAtMs, input.nowMs, t.crawlerStaleMs),
    classifyZaloToken(input.zalo.tokenExpiresAtMs, input.zalo.refresh, input.nowMs, t),
    classifyZaloDelivery(input.zalo.delivered24h, input.zalo.failed24h, t),
    classifyNotificationSilence(input.notify.lastSuccessfulSendAtMs, input.nowMs, t.notifySilenceDownMs),
    classifyZaloPayment(input.zalo.payment),
  ];

  // Only meaningful when we could read the scheduler's uptime; if not, the
  // service:scheduler probe already reports it down.
  if (input.schedulerUptimeSeconds !== null) {
    checks.push(classifyDailyReset(input.schedulerUptimeSeconds, t.resetMaxUptimeSeconds));
  }

  const alerts = checks.filter((c) => c.severity === "down").map((c) => c.detail);
  return { healthy: alerts.length === 0, alerts, checks };
}

export function shouldAlert(report: HealthReport): boolean {
  return report.checks.some((c) => c.severity === "down");
}
