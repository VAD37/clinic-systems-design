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

/** vietmis login health — consecutive login-distinct crawler failures (from scheduler_run_log). */
export interface VietmisLoginInput {
  /**
   * How many of the most-recent `cron-incremental-prescription-refresh` runs failed
   * consecutively with a *login-distinct* error_msg, counting back from the newest run
   * and stopping at the first run that is NOT a login failure (a success OR a non-login
   * failure resets it). 0 = login is not the current problem.
   */
  consecutiveLoginFailures: number;
  /** error_msg of the most recent login-tagged failure, for the alert body; null otherwise. */
  lastDetail: string | null;
}

export interface HealthInput {
  nowMs: number;
  /** One per container/service probed over the internal network. */
  services: ServiceProbe[];
  /** Start (ms) of the last *successful* incremental refresh; null = never succeeded.
   *  Keyed off success (not any run) so a crawler that runs but fails every time —
   *  the headed-browser incident — can't read as fresh. */
  crawler: {
    lastSuccessStartedAtMs: number | null;
    /**
     * Consecutive most-recent `cron-incremental-prescription-refresh` runs that failed
     * (counting back from the newest, stopping at the first `ok`). Drives the
     * crawler-crash-loop check. Optional so older callers/fixtures still compile.
     *   - absent (`undefined`) = 0 (no crash loop observed) — legacy/fixture default.
     *   - `null` = the collector itself THREW (partial DB degradation) → fail loud:
     *     the dimension is classified `down`, never the healthy default (BUG #5).
     */
    consecutiveFailures?: number | null;
  };
  /**
   * New-prescription inflow: epoch ms of the most recently *inserted* prescription row
   * (`vietmis_prescriptions.first_synced_at`, which is fixed at insert and never touched by
   * the upsert's ON CONFLICT branch); null = no prescriptions in the DB yet. Detects a
   * crawler that runs "green" but returns an empty/selector-drifted list — today a GREEN run.
   */
  prescriptions: { lastInsertAtMs: number | null };
  /** Patient-notification activity: start (ms) of the last *successful* send. */
  notify: { lastSuccessfulSendAtMs: number | null };
  /**
   * vietmis login health — consecutive login-distinct crawler failures. Optional so older
   * callers/fixtures still compile.
   *   - absent (`undefined`) = no login failures observed (ok) — legacy/fixture default.
   *   - `null` = the collector THREW → fail loud, classified `down` (BUG #5).
   */
  vietmisLogin?: VietmisLoginInput | null;
  zalo: {
    /** 24h delivered count; `null` = the 24h-counts collector THREW → delivery `down` (BUG #5). */
    delivered24h: number | null;
    /** 24h failed count; `null` = the 24h-counts collector THREW → delivery `down` (BUG #5). */
    failed24h: number | null;
    /** Zalo token expiry epoch ms; null = no token file. */
    tokenExpiresAtMs: number | null;
    /** Health of the every-4h token-refresh cron — the real "refresh failing" signal.
     *  `null` = the refresh-status collector THREW → token `down` (fail loud, BUG #5). */
    refresh: ZaloRefreshInput | null;
    /**
     * Billing/charge failures (-137/-115/…) in the last 24h, by persisted error_code.
     * Optional so older callers/fixtures still compile — absent = treated as none.
     */
    payment?: { count: number; lastDetail: string | null };
  };
  /**
   * Transactional-outbox delivery health — messages dead-lettered (status='dead')
   * in the last 24h. This is the durable "an outbound send permanently failed"
   * signal after the F-phase cutover (true send failures surface here, not on the
   * event status). Optional so older callers/fixtures still compile — absent = 0
   * (no dead letters observed). `deadLetter24h = null` = the collector THREW →
   * fail loud, classified `down` (BUG #5).
   */
  outbox?: { deadLetter24h: number | null };
  /** backend-scheduler process uptime; null = couldn't reach it (service probe covers that). */
  schedulerUptimeSeconds: number | null;
  /**
   * Used-disk percentage of the watched filesystem (0–100); null = couldn't read it
   * (statfs unsupported / path missing). A single-VM's likeliest total-outage cause —
   * watched by nothing else. null → warn (missing signal must not false-page), never down.
   * Optional so older callers/fixtures still compile — absent = null (unknown).
   */
  diskUsedPercent?: number | null;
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
  /** No *newly inserted* prescription row within this window = crawler may be silently
   *  returning empty (selector drift). Conservative fixed window (see DEFAULT_THRESHOLDS). */
  prescriptionSilenceDownMs: number;
  /** This many consecutive failed incremental-refresh runs = crawler crash-looping. */
  crawlerCrashLoopDown: number;
  /** This many consecutive login-distinct crawler failures = vietmis login broken. */
  vietmisLoginFailuresDown: number;
  /** This many outbox messages dead-lettered in 24h = the delivery worker is
   *  permanently failing sends (bad token/billing/template) — page. */
  outboxDeadLetterDown: number;
  /** Backstop: token closer than this to expiry = serious, regardless of cron state. */
  tokenDownMs: number;
  /** Token closer than this (but beyond tokenDownMs) = warning only. */
  tokenWarnMs: number;
  /** Scheduler uptime beyond this = the nightly liveness→autoheal reset never fired. */
  resetMaxUptimeSeconds: number;
  /** Disk used% at or above this = serious (a full disk takes the whole VM down). */
  diskUsageDown: number;
  /** Disk used% at or above this (but below diskUsageDown) = warning only. */
  diskUsageWarn: number;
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
  // 3 days of zero successful sends → alert. 3 (not 2) because the clinic is closed
  // Sundays + on public holidays and only sends on days with patients, so a Fri/Sat →
  // Mon gap can top 48h with nobody at fault; 3 days clears a normal weekend/holiday
  // yet still catches a truly starved pipeline. Env-tunable via HEALTHCHECK_NOTIFY_SILENCE_DAYS.
  notifySilenceDownMs: 3 * DAY,
  // Silent-empty-crawl floor. 72h (not the roadmap's suggested 48h) because THIS
  // clinic's real schedule (working_hours in clinic_config: Mon–Fri 16:30–19:00,
  // Sat 09:00–12:00, Sun closed) makes 48h false-page across a normal weekend: the
  // last Saturday exam (~12:00) → Monday reopen (16:30) is ~52h with zero new rows,
  // and a quiet Saturday stretches the legit gap to ~70h (Fri 19:00 → Mon 16:30).
  // A clean working-days signal is NOT available in the backend (working_hours is
  // only served as passthrough JSON to the miniapp; no is-open-on-date helper +
  // holiday-override math exists), so per the task we use a conservative fixed
  // window rather than inventing one. Env-tunable via HEALTHCHECK_PRESCRIPTION_SILENCE_HOURS
  // (raise during multi-day closures like Tet). This complements — not replaces —
  // the 45-min crawler-freshness + crash-loop probes; it's the slow backstop for
  // "runs green, returns empty".
  prescriptionSilenceDownMs: 72 * HOUR,
  // 6 consecutive failed incremental refreshes ≈ 30 min at the 5-min cadence.
  crawlerCrashLoopDown: 6,
  // 2 consecutive login-distinct failures = login broken (its own check so the
  // alert says "login broken", not "crawl broken").
  vietmisLoginFailuresDown: 2,
  // Any dead-letter is worth a look: a 'dead' outbox row means a send was retried
  // to the ceiling (or failed non-retryably) and permanently given up — the patient
  // got nothing. Default 1; operator-tunable via HEALTHCHECK_OUTBOX_DEADLETTER_DOWN.
  outboxDeadLetterDown: 1,
  tokenDownMs: 3 * HOUR,  // backstop only: just above the scheduler's 2h "sends break" line
  tokenWarnMs: 6 * HOUR,
  resetMaxUptimeSeconds: 26 * 3600, // a day's restart + slack
  // Disk fills silently and takes the whole single VM down (Postgres write errors,
  // crawler artifacts, log rotation all fail at once). Plain constants — no
  // per-environment tuning needed. 85% = page while there's still runway to clear
  // space; 75% = early heads-up.
  diskUsageDown: 85,
  diskUsageWarn: 75,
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
  lastPrescriptionInsertAtMs: number | null,
  nowMs: number,
  silenceMs: number,
): HealthCheck {
  // No send history at all = a fresh deploy / empty DB, not a proven outage — warn
  // (visible on the board) but don't page.
  if (lastSuccessfulSendAtMs === null) {
    return { name: "notify-activity", severity: "warn", detail: "no successful patient notification on record yet" };
  }
  const age = nowMs - lastSuccessfulSendAtMs;
  if (age > silenceMs) {
    const ageDays = Math.floor(age / DAY);
    // A send gap is only a BROKEN pipeline if there was anything to send. When no new
    // prescription arrived within the same window, zero sends is EXPECTED — the clinic
    // is closed (Sunday, public holiday, quiet spell), nobody's fault. Gate on inflow
    // so a 2–3 day holiday self-suppresses with NO hardcoded calendar; a genuinely
    // starved pipeline (prescriptions arriving but nothing going out) still pages.
    // prescription-inflow separately watches the crawler-returns-empty case.
    const inflowStale = lastPrescriptionInsertAtMs === null || nowMs - lastPrescriptionInsertAtMs > silenceMs;
    if (inflowStale) {
      return {
        name: "notify-activity",
        severity: "warn",
        detail: `no patient notification in ${ageDays}d, but no new prescriptions either — clinic likely closed/quiet, not a pipeline fault`,
      };
    }
    return {
      name: "notify-activity",
      severity: "down",
      detail: `no patient notification sent in ${ageDays}d despite new prescriptions arriving — the send pipeline (workflow → Zalo) may be broken`,
    };
  }
  // Clamp so clock skew / a future DB timestamp can't print "-2h ago".
  const ageH = Math.max(0, Math.round(age / HOUR));
  return { name: "notify-activity", severity: "ok", detail: `last patient notification ${ageH}h ago` };
}

function classifyZaloToken(
  tokenExpiresAtMs: number | null,
  refresh: ZaloRefreshInput | null,
  nowMs: number,
  t: HealthThresholds,
): HealthCheck {
  // Fail loud: the refresh-status collector threw (partial DB degradation) — the
  // token/refresh signal is UNKNOWN, so page rather than assume "refresh ok" (BUG #5).
  if (refresh === null) {
    return {
      name: "zalo-token",
      severity: "down",
      detail: "Zalo token-refresh signal unavailable — could not read scheduler_run_log (health unknown)",
    };
  }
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

function classifyZaloDelivery(
  delivered: number | null,
  failed: number | null,
  t: HealthThresholds,
): HealthCheck {
  // Fail loud: the 24h-counts collector threw — the delivery signal is UNKNOWN, so
  // page rather than assume "0 failures" (BUG #5).
  if (delivered === null || failed === null) {
    return {
      name: "zalo-delivery",
      severity: "down",
      detail: "Zalo delivery signal unavailable — could not read messaging events (health unknown)",
    };
  }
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

function classifyPrescriptionInflow(
  lastInsertAtMs: number | null,
  nowMs: number,
  silenceMs: number,
): HealthCheck {
  // No prescriptions at all = a fresh deploy / empty DB, not a proven outage — warn
  // (visible on the board), don't page. Same "no-history is warn" rule as
  // classifyNotificationSilence. Once anything has been inserted, a gap longer than
  // the (conservative, weekend-safe) window means the crawler is likely running
  // "green" but returning an empty / selector-drifted list — the exact failure that
  // every other probe (freshness, crash-loop) reads as healthy.
  if (lastInsertAtMs === null) {
    return {
      name: "prescription-inflow",
      severity: "warn",
      detail: "no prescriptions in the database yet (fresh deploy / empty DB)",
    };
  }
  const age = nowMs - lastInsertAtMs;
  if (age > silenceMs) {
    const ageH = Math.floor(age / HOUR);
    return {
      name: "prescription-inflow",
      severity: "down",
      detail: `no new prescriptions in ${ageH}h — the crawler may be silently returning an empty list (selector drift)`,
    };
  }
  // Clamp so clock skew / a future DB timestamp can't print "-2h ago".
  const ageH = Math.max(0, Math.round(age / HOUR));
  return { name: "prescription-inflow", severity: "ok", detail: `last new prescription ${ageH}h ago` };
}

function classifyCrawlerCrashLoop(
  consecutiveFailures: number | null | undefined,
  downThreshold: number,
): HealthCheck {
  // Fail loud: null = the collector threw (partial DB degradation) — the crash-loop
  // signal is UNKNOWN, so page rather than assume "0 failures" (BUG #5). undefined =
  // legacy/fixture absence = 0 (ok).
  if (consecutiveFailures === null) {
    return {
      name: "crawler-crash-loop",
      severity: "down",
      detail: "crawler crash-loop signal unavailable — could not read scheduler_run_log (health unknown)",
    };
  }
  const failures = consecutiveFailures ?? 0;
  // Distinct from classifyCrawler (staleness): this fires on *repeated crashes*, not
  // on age. At the 5-min cadence, `downThreshold` (default 6) consecutive failures ≈
  // 30 min of the crawler failing on every single tick.
  if (failures >= downThreshold) {
    const approxMin = failures * 5; // 5-min incremental-refresh cadence
    return {
      name: "crawler-crash-loop",
      severity: "down",
      detail: `crawler failing every run — ${failures} consecutive failures (~${approxMin} min)`,
    };
  }
  return {
    name: "crawler-crash-loop",
    severity: "ok",
    detail:
      failures > 0
        ? `${failures} recent crawler failure(s) — below the crash-loop threshold`
        : "no consecutive crawler failures",
  };
}

function classifyVietmisLogin(
  login: VietmisLoginInput | null | undefined,
  downThreshold: number,
): HealthCheck {
  // Fail loud: null = the collector threw — the login signal is UNKNOWN, so page
  // rather than assume "login ok" (BUG #5). undefined = legacy/fixture absence = ok.
  if (login === null) {
    return {
      name: "vietmis-login",
      severity: "down",
      detail: "vietmis-login signal unavailable — could not read scheduler_run_log (health unknown)",
    };
  }
  const status = login ?? { consecutiveLoginFailures: 0, lastDetail: null };
  // Its own check_name so the alert reads "login broken", not "crawl broken": a login
  // outage and a scrape/selector outage need different first responses (rotate creds
  // vs fix a selector). `downThreshold` (default 2) consecutive login-distinct failures
  // rules out a one-off transient before paging.
  if (status.consecutiveLoginFailures >= downThreshold) {
    const why = status.lastDetail ? `: ${status.lastDetail}` : "";
    return {
      name: "vietmis-login",
      severity: "down",
      detail: `vietmis login broken — ${status.consecutiveLoginFailures} consecutive login failures${why}`,
    };
  }
  return { name: "vietmis-login", severity: "ok", detail: "vietmis login ok" };
}

export function classifyOutboxDeadLetter(
  deadCount24h: number | null | undefined,
  downThreshold: number,
): HealthCheck {
  // Fail loud: null = the collector threw — the dead-letter signal is UNKNOWN, so
  // page rather than assume "0 dead letters" (BUG #5). undefined = legacy/fixture
  // absence = 0 (ok).
  if (deadCount24h === null) {
    return {
      name: "outbox-deadletter",
      severity: "down",
      detail: "outbox dead-letter signal unavailable — could not read outbox_messages (health unknown)",
    };
  }
  const deadCount = deadCount24h ?? 0;
  // The authoritative "a send actually failed for good" signal after the outbox
  // cutover: a 'dead' row was retried to the ceiling (or failed non-retryably) and
  // permanently abandoned. Distinct from zalo-delivery (a fail-RATE over attempts) —
  // this is terminal give-ups. The worker also emails on each newly-dead batch; this
  // dimension is the durable board/alert-state signal.
  if (deadCount >= downThreshold) {
    return {
      name: "outbox-deadletter",
      severity: "down",
      detail: `${deadCount} outbound message(s) dead-lettered in 24h — permanent send failures (check Zalo token/billing/template)`,
    };
  }
  return {
    name: "outbox-deadletter",
    severity: "ok",
    detail:
      deadCount > 0
        ? `${deadCount} dead-lettered in 24h — below the alert threshold`
        : "no dead-lettered messages in 24h",
  };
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

function classifyDiskUsage(usedPercent: number | null, t: HealthThresholds): HealthCheck {
  // A single-VM's likeliest total-outage cause — a full disk breaks Postgres writes,
  // crawler artifacts, and log rotation all at once, and nothing else watches it.
  // A missing signal (statfs unsupported / path gone) must NOT page: report warn so
  // it's visible on the board without false-alarming.
  if (usedPercent === null) {
    return { name: "disk-usage", severity: "warn", detail: "disk usage unknown — could not read filesystem stats" };
  }
  const pct = Math.round(usedPercent);
  if (usedPercent >= t.diskUsageDown) {
    return { name: "disk-usage", severity: "down", detail: `disk ${pct}% full — free space or the VM will fail (Postgres, crawler, logs)` };
  }
  if (usedPercent >= t.diskUsageWarn) {
    return { name: "disk-usage", severity: "warn", detail: `disk ${pct}% full — approaching the ${t.diskUsageDown}% ceiling` };
  }
  return { name: "disk-usage", severity: "ok", detail: `disk ${pct}% full` };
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
    classifyNotificationSilence(input.notify.lastSuccessfulSendAtMs, input.prescriptions.lastInsertAtMs, input.nowMs, t.notifySilenceDownMs),
    classifyZaloPayment(input.zalo.payment),
    classifyPrescriptionInflow(input.prescriptions.lastInsertAtMs, input.nowMs, t.prescriptionSilenceDownMs),
    // Pass the raw value (which may be the `null` collector-error sentinel) straight
    // through — each classifier distinguishes null (collector threw → down, fail loud)
    // from undefined (legacy absence → healthy default). See BUG #5.
    classifyCrawlerCrashLoop(input.crawler.consecutiveFailures, t.crawlerCrashLoopDown),
    classifyVietmisLogin(input.vietmisLogin, t.vietmisLoginFailuresDown),
    classifyOutboxDeadLetter(input.outbox ? input.outbox.deadLetter24h : undefined, t.outboxDeadLetterDown),
    classifyDiskUsage(input.diskUsedPercent ?? null, t),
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
