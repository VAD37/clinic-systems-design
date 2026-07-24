# Service: healthcheck (near-real-time health report + alerting)

> Status: CURRENT — verified 2026-07-22 (wiring spot-checked: `HEALTHCHECK_ENABLED` defaults **false** in compose; cadence env-driven `HEALTHCHECK_CRON`, default `*/15 * * * *`, scheduled in `index-api.ts:673`; `/health/report` served by `index-api.ts`. Added the C.3 critical-failure probes: prescription-inflow, crawler-crash-loop, vietmis-login. Added the Phase E monitor: four SQL metric views + daily business digest + `/health/report` `business` section.)

**Role:** Every ~15 min, answer "is production healthy?" and email the operator
promptly — but only once per incident — when something is seriously broken. Lives
**inside `backend-api`** (not a separate container) so it observes the
scheduler/crawler *from outside* — the failure mode that pinned the crawler lock
for 33 days was exactly one the scheduler could not self-report.

Source: `backend/src/services/healthcheck/`. Wired in `backend/src/index-api.ts`.

## What it checks (and the only things that email you)

| Dimension | Signal | Alerts when |
|---|---|---|
| Container liveness | probe each service over `prodnet` | a container is **down** |
| Crawler / Playwright | last **successful** incremental refresh age (`scheduler_run_log`, `ok = true`) | refresh older than 45 min = **wedged or failing every run** |
| **Crawler crash-loop** | consecutive failed `cron-incremental-prescription-refresh` runs (`scheduler_run_log`, newest-first, stop at first `ok`) | **≥6 consecutive failures** (~30 min at the 5-min cadence) = **crawler crashing every run** — distinct from the 45-min *staleness* check, fires on repeated crash |
| **Prescription inflow (silent-empty crawl)** | most recent `vietmis_prescriptions.first_synced_at` (advances only on a brand-**new** row; the upsert's `ON CONFLICT` never touches it) | **no new prescription inserted in `HEALTHCHECK_PRESCRIPTION_SILENCE_HOURS`** (default 72h) = crawler running "green" but returning an **empty / selector-drifted list** — which today is a GREEN run |
| **vietmis login** | consecutive **login-distinct** crawler failures (`scheduler_run_log.error_msg` matched against login markers, newest-first) | **≥2 consecutive login failures** = **login broken** — its own `check_name` so the alert says "login broken", not "crawl broken" |
| Notification activity | last **successful** patient send (`patient_workflow_events`, `status = done`) | no successful send in `HEALTHCHECK_NOTIFY_SILENCE_DAYS` (default 2) = **pipeline starved** |
| Zalo systemic | 24h `done` vs `failed` rate on messaging events | ≥50% of ≥3 sends failing (billing/topup, token) |
| **Zalo billing** | 24h failed events whose persisted `error_code` is a payment code (`-137`/`-115`/…) | **any** billing/charge failure in 24h — "top up the ZBS account" |
| Zalo token | every-4h `cron-zalo-token-refresh` success/failure (`scheduler_run_log`) + expiry backstop | refresh **failed** / **stale** (>9h no success), token missing, or <3h to expiry |
| Daily reset | scheduler `process.uptime()` via its `/health` | uptime >26h = nightly liveness→autoheal reset stuck |
| **Disk usage** | used% of the watched filesystem via `fs.promises.statfs` (`HEALTHCHECK_DISK_PATH`, default `/`) | **used% ≥85** = **serious** (a full disk takes the whole single VM down — Postgres writes, crawler artifacts, log rotation all fail at once); **≥75** = `warn`; an **unknown** figure (statfs unsupported / path missing) is `warn`, never `down`, so a missing signal can't false-page |
| Total VM/api death | Healthchecks.io dead-man's-switch | the ping stops arriving |

Severity ladder: `ok` / `warn` (shown, never emailed) / `down` (emailed). One
failure among many successes is **not** systemic and does not alert.

> **Why keyed off *success*, not *last run*:** a crawler that runs every 5 min but
> fails instantly (e.g. `CRAWLER_HEADLESS=false` in a container with no X server)
> keeps writing a fresh `scheduler_run_log` row every tick. The old "last run of
> any status < 45 min" probe read that as healthy and stayed silent through a
> 29-day outage. Both the crawler and notification checks now measure the last
> **successful** event, so a fast-failing job can no longer masquerade as fresh.
> `notify-activity` with no history yet is `warn` (fresh deploy), not a false page.

## Alert dedup + recovery (why 15-min cadence doesn't spam)

Each run reconciles the current `down` checks against the `alert_state` table
(`services/healthcheck/alert-state.ts`, pure core `decideAlerts`). Per check, it
emails when the check **newly** goes down, or when it is still down and the last
email is older than `HEALTHCHECK_ALERT_REPEAT_HOURS` (default 6h). When a check
returns to healthy it sends one **`[RECOVERED]`** notice and stops tracking it.
Every check is tracked independently by name, so a persistent incident on one
check never suppresses a fresh alert on another. If the state store itself fails,
the job **fails open** — it alerts on the raw down set rather than going silent.

`alert_state` self-creates on `backend-api` startup (`ensureAlertStateTable`)
because `make prod-deploy` restarts without running `db:init`.

## Independence / non-blocking

`collectHealthInput` runs the service probes in one `Promise.all` and the SQL
collectors in a second; the low-level probes never throw (internal
`try/catch → false`) and every collector is wrapped in `.catch(fallback)`. A
single failing or slow dependency can never abort or block the others. On a collector
throw the **six failure-signal collectors** map their `null` to `down` (fail-loud, "BUG #5"
in `probes.ts:collectHealthInput`), while freshness / positive-signal collectors treat
`null` as no-history (`ok`/`warn`) — so a partial-DB failure of *those* reads healthy. In `run.ts`, reconcile / email / ping are each
isolated so one failure can't crash the api process or block the dead-man's-switch
ping.

## File map

| File | Purpose |
|---|---|
| `report.ts` | **Pure** classifier — `buildHealthReport()`, `shouldAlert()`, incl. `classifyZaloPayment`, `classifyPrescriptionInflow`, `classifyCrawlerCrashLoop`, `classifyVietmisLogin`, `classifyDiskUsage`. Unit-tested like `scheduler/liveness.ts`. |
| `probes.ts` | Impure collectors — concurrent HTTP probes + 24h SQL (`patient_workflow_events` incl. payment-coded failures, `scheduler_run_log`) + token expiry + new-prescription inflow (`getPrescriptionLastInsertMs`), crawler crash-loop (`getCrawlerConsecutiveFailures`), vietmis-login streak (`getVietmisLoginStatus`), disk usage via `statfs` (`getDiskUsagePercent`). Defensive: never throws; a collector failure degrades to a `null` sentinel — the six failure-signal collectors classify that `down` (fail-loud), freshness/positive-signal ones `ok`/`warn` (no-history). |
| `metrics.ts` | **Phase E monitor** — `ensureMetricViews()` (self-creates the four SQL views, mirrors `ensureAlertStateTable`), typed collectors, and `getBusinessSnapshot()` (cached ~5 min). Impure DB side of the business digest + `/health/report` `business` section. |
| `alert-state.ts` | Dedup + recovery — pure `decideAlerts()`, DB `reconcileAlerts()`, `ensureAlertStateTable()`. |
| `render.ts` | Pure `renderAlertEmail()` → `{subject, text, html}`; deduped alert set + a Recovered section. Also **`renderBusinessDigest()`** — the separate daily-digest email (pure, unit-tested). |
| `notify.ts` | `sendAlertEmail()` (SMTP via NocoDB's `NC_SMTP_*` Gmail) + `pingHealthchecks()`. Best-effort. |
| `run.ts` | `getHealthReportSnapshot()` (endpoint) + `runHealthReportJob()` (alert cron/script) + `runDailyDigestJob()` (business digest cron) + `getBusinessReport()`. Shared so they can't drift. |

## Business monitor (Phase E) — digest + metric views

Separate from the alert loop above. Four read-only SQL views aggregate tables that
already exist (no Prometheus/Grafana), self-created on `backend-api` startup by
`ensureMetricViews()` (`make prod-deploy` restarts without `db:init`) and mirrored in
`db/schema.sql` §10d:

| View | Source | Content |
|---|---|---|
| `v_weekly_new_patients` | `clients.created_at` | new patients per ISO week, last 12 weeks, zero-filled (index 0 = current week) |
| `v_daily_messages` | `patient_workflow_events` | sent/failed/skipped per VN-local day, last 30 days |
| `v_job_health` | `scheduler_run_log` | per job: last-success age + 24h failure/run counts |
| `v_workflow_backlog` | `patient_workflow_events` | pending events bucketed by age (`0-1h`/`1-24h`/`1-7d`/`7d+`) |

> **`v_daily_messages` source note:** message outcomes come from
> `patient_workflow_events.status` (`done`=sent), **not** `zalo_messages` — that table
> has no status column (only `direction`/`message_type`/`sent_at`). Same source + event
> types the delivery probe uses.

**Daily digest:** a distinct cron (default `0 0 * * *` = 07:00 VN, `MONITOR_DIGEST_CRON`)
emails the business block via `renderBusinessDigest()` — new patients this week vs last,
yesterday's sent/failed/skipped, per-job health table, backlog. Gated by
`MONITOR_DIGEST_ENABLED` (default off), reuses `sendAlertEmail` transport +
`HEALTHCHECK_ALERT_EMAIL` recipient. The critical-alert email stays lean and
alarm-only — business numbers live only here.

**`/health/report`:** gains an additive `business` object (same snapshot, cached ~5 min).
A collection failure degrades it to `null` and never changes the health status code;
the existing `{ healthy, alerts[], checks[] }` shape is preserved.

## API

`GET /health/report` on `backend-api` — internal only (no auth, not routed via
Traefik). `200` when healthy, `503` when anything is `down`. Body: `{ healthy,
alerts[], checks[] }`. Inspect on the VM:

```sh
docker exec clinic_backend_api node -e "fetch('http://localhost:3002/health/report').then(r=>r.text()).then(console.log)"
```

## Schedule

Every 15 min by default (`HEALTHCHECK_CRON = */15 * * * *`; containers run UTC).
Config-driven — change the env var and redeploy. Gated by `HEALTHCHECK_ENABLED`;
off in dev/test. Set the Healthchecks.io monitor period to ~2× the cron interval.

## Config (env)

| Var | Meaning |
|---|---|
| `HEALTHCHECK_ENABLED` | `true` turns the cron on (default false) |
| `HEALTHCHECK_CRON` | cron expression (default `*/15 * * * *`) |
| `HEALTHCHECK_ALERT_REPEAT_HOURS` | while a check stays down, re-email at most this often (default 6) |
| `HEALTHCHECK_ALERT_EMAIL` | recipient (`you@example.com`) |
| `HEALTHCHECK_PING_URL` | Healthchecks.io ping URL (dead-man's-switch); empty = disabled |
| `HEALTHCHECK_NOTIFY_SILENCE_DAYS` | days with zero successful patient sends before `notify-activity` goes `down` (default 2; aggressive — raise if weekends/low volume make it noisy) |
| `HEALTHCHECK_PRESCRIPTION_SILENCE_HOURS` | hours with **no new prescription row** before `prescription-inflow` goes `down` (default **72**). Conservative on purpose: the clinic is open Mon–Sat (Sun closed), so the longest *legit* no-new-row gap is ~52h (Sat noon → Mon 16:30 reopen) and ~70h on a quiet Saturday — a shorter window false-pages across a normal weekend. Raise during multi-day closures (e.g. Tet). No clean backend working-days signal exists (`working_hours` is only served as passthrough JSON to the miniapp), so this is a fixed window rather than a working-days count. |
| `NC_SMTP_*` | reused from NocoDB; the SMTP transport |
| `HEALTHCHECK_SCHEDULER_URL` / `_MINIO_URL` / `_NOCODB_URL` | probe targets; defaults match compose service DNS |
| `HEALTHCHECK_DISK_PATH` | filesystem the `disk-usage` probe watches via `statfs` (default `/`). **Container-vs-host caveat:** inside `backend-api` the overlay root (`/`) reflects the host's underlying disk on clinic-0's single-disk Docker setup, so the default is a good proxy for a full-VM disk. Point it at a dedicated data-mount path if the data volume lives on a separate filesystem. |
| `MONITOR_DIGEST_ENABLED` | `true` turns the daily business digest cron on (default false) |
| `MONITOR_DIGEST_CRON` | digest cron expression (default `0 0 * * *` = 07:00 VN) |

Related: `ZALO_SEND_MAX_ATTEMPTS` (default 5) governs how many times a workflow
send retries a transient failure (missing token file, network, retryable Zalo
error) before it is marked terminally `failed` — see `services/workflows/send-failure.ts`.

**Code-constant thresholds (redeploy to change, in `DEFAULT_THRESHOLDS`):** the
crawler-crash-loop count (`crawlerCrashLoopDown = 6`), the vietmis-login count
(`vietmisLoginFailuresDown = 2`), and the disk-usage percentages
(`diskUsageDown = 85`, `diskUsageWarn = 75`) are plain constants, not env vars — they
don't need per-environment tuning. (Only the disk *path* is env-configurable, via
`HEALTHCHECK_DISK_PATH`.)

**vietmis-login probe — signal source:** the login collector matches
`scheduler_run_log.error_msg` against login-distinct markers both login paths emit
(Playwright `vietmis-crawler/auth.ts` → "could not find login page" / "vietmis login
failed"; the browser-free `vietmis-http` → typed `VietmisAuthError` messages "login
rejected" / "login form not found" / "headless login …" / "login page returned"). The
Playwright credential-rejection path throws `"vietmis login failed"` **only when the site
is still serving the login page after a submit** — an unambiguous failure. A
`checkLoggedIn` false-negative (off the login page but `#mmenu_profile_link` absent) stays
non-fatal (warn + proceed) on purpose, so a stale logged-in selector can't kill an
actually-logged-in crawl or raise a false page.

## Run once / manual

```sh
cd backend && npm run healthcheck:once            # print board; email only if a check is newly/again down
cd backend && npm run healthcheck:once -- --force-email   # force email (SMTP smoke test)
make prod-healthcheck-now                          # same, on the api container
```

## Testing

- Unit (`tests/unit/healthcheck/`): the classifier (incl. payment), renderer
  (incl. recovery), and the `decideAlerts` dedup/recovery logic.
- Integration (`tests/integration/healthcheck/`): the SQL collectors against
  `clinic_test` (needs Postgres).
- HTTP probes: exercised by the `--once` smoke test against live services.
