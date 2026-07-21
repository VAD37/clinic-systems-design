# Service: healthcheck (daily health report + alerting)

> Status: CURRENT — verified 2026-07-21 (wiring spot-checked: `HEALTHCHECK_ENABLED` defaults **false** in compose; cron `0 0 * * *` UTC = 07:00 VN inside `backend-api`; `/health/report` served by `index-api.ts`)

**Role:** Once a day, answer "is production healthy?" and email the operator only
when something is seriously broken. Lives **inside `backend-api`** (not a separate
container) so it observes the scheduler/crawler *from outside* — the failure mode
that pinned the crawler lock for 33 days was exactly one the scheduler could not
self-report.

Source: `backend/src/services/healthcheck/`. Wired in `backend/src/index-api.ts`.

## What it checks (and the only things that email you)

| Dimension | Signal | Alerts when |
|---|---|---|
| Container liveness | probe each service over `prodnet` | a container is **down** |
| Crawler / Playwright | last **successful** incremental refresh age (`scheduler_run_log`, `ok = true`) | refresh older than 45 min = **wedged or failing every run** |
| Notification activity | last **successful** patient send (`patient_workflow_events`, `status = done`) | no successful send in `HEALTHCHECK_NOTIFY_SILENCE_DAYS` (default 2) = **pipeline starved** |
| Zalo systemic | 24h `done` vs `failed` rate on messaging events | ≥50% of ≥3 sends failing (billing/topup, token) |
| Zalo token | `getTokenExpiry()` | token <24h to expiry (refresh failing) |
| Daily reset | scheduler `process.uptime()` via its `/health` | uptime >26h = nightly liveness→autoheal reset stuck |
| Total VM/api death | Healthchecks.io dead-man's-switch | the daily ping stops arriving |

Severity ladder: `ok` / `warn` (shown, never emailed) / `down` (emailed). One
failure among many successes is **not** systemic and does not alert.

> **Why keyed off *success*, not *last run*:** a crawler that runs every 5 min but
> fails instantly (e.g. `CRAWLER_HEADLESS=false` in a container with no X server)
> keeps writing a fresh `scheduler_run_log` row every tick. The old "last run of
> any status < 45 min" probe read that as healthy and stayed silent through a
> 29-day outage. Both the crawler and notification checks now measure the last
> **successful** event, so a fast-failing job can no longer masquerade as fresh.
> `notify-activity` with no history yet is `warn` (fresh deploy), not a false page.

## File map

| File | Purpose |
|---|---|
| `report.ts` | **Pure** classifier — `buildHealthReport()`, `shouldAlert()`. Unit-tested like `scheduler/liveness.ts`. |
| `probes.ts` | Impure collectors — HTTP probes + 24h SQL (`patient_workflow_events`, `scheduler_run_log`) + token expiry. Defensive: a dead dependency degrades to down/null, never throws. |
| `render.ts` | Pure `renderAlertEmail()` → `{subject, text, html}`. |
| `notify.ts` | `sendAlertEmail()` (SMTP via NocoDB's `NC_SMTP_*` Gmail) + `pingHealthchecks()`. Best-effort. |
| `run.ts` | `getHealthReportSnapshot()` (endpoint) + `runHealthReportJob()` (cron/script). Shared so they can't drift. |

## API

`GET /health/report` on `backend-api` — internal only (no auth, not routed via
Traefik). `200` when healthy, `503` when anything is `down`. Body: `{ healthy,
alerts[], checks[] }`. Inspect on the VM:

```sh
docker exec clinic_backend_api node -e "fetch('http://localhost:3002/health/report').then(r=>r.text()).then(console.log)"
```

## Schedule

Daily at **`0 0 * * *` UTC = 07:00 VN** (containers run UTC; well clear of the
scheduler's 00:00-VN hygiene restart). Code-baked in `index-api.ts` — redeploy to
change. Gated by `HEALTHCHECK_ENABLED`; off in dev/test.

## Config (env)

| Var | Meaning |
|---|---|
| `HEALTHCHECK_ENABLED` | `true` turns the daily cron on (default false) |
| `HEALTHCHECK_ALERT_EMAIL` | recipient (`you@example.com`) |
| `HEALTHCHECK_PING_URL` | Healthchecks.io ping URL (dead-man's-switch); empty = disabled |
| `HEALTHCHECK_NOTIFY_SILENCE_DAYS` | days with zero successful patient sends before `notify-activity` goes `down` (default 2; aggressive — raise if weekends/low volume make it noisy) |
| `NC_SMTP_*` | reused from NocoDB; the SMTP transport |
| `HEALTHCHECK_SCHEDULER_URL` / `_MINIO_URL` / `_NOCODB_URL` | probe targets; defaults match compose service DNS |

## Run once / manual

```sh
cd backend && npm run healthcheck:once            # print board; email only if down
cd backend && npm run healthcheck:once -- --force-email   # force email (SMTP smoke test)
make prod-healthcheck-now                          # same, on the api container
```

## Testing

- Unit (`tests/unit/healthcheck/`): the classifier + renderer — healthy day,
  container down, crawler wedged, Zalo high fail-rate, token expiring, uptime>26h.
- Integration (`tests/integration/healthcheck/`): the two SQL collectors against
  `clinic_test` (needs Postgres).
- HTTP probes: exercised by the `--once` smoke test against live services.
