# Zalo delivery resilience + near-real-time critical alerting — design

Date: 2026-07-21
Status: approved-for-implementation (background job, requested as "make a new PR of permanent fix")

## Problem (from the post-migration investigation)

After the GCP → clinic-0 migration:

1. **ENOENT permanently kills sends.** On first boot the scheduler ran before
   `.secrets/zalo-tokens.json` was in place. `getAccessToken()` threw a raw Node
   `ENOENT`, the workflow handler caught it and called `markEventFailed` →
   `status='failed'` (terminal). The drain loop only re-processes `status='pending'`,
   so those 8 `prescription_delivery` events are dead with no retry, even though the
   token file existed minutes later (boot #2 refreshed it fine).

2. **`-1124 Parameter has invalid format`** appears on ZBS template sends. The date
   params are already `DD/MM/YYYY` (and historical sends succeeded with that layout,
   so the format is correct for our templates), but there is no pre-send validation
   of DATE params and, when Zalo does reject one, the failure stores only a message
   string — the numeric code and the offending params are lost, so it is not
   diagnosable.

3. **`-137 ZBS Account charge failure`** (Zalo billing down) and token-refresh
   failures are only visible in a **once-daily** health report, and the report cannot
   tell a `-137` payment failure from any other send failure because failed events
   don't persist the error code.

The operator wants: **an email the moment any of these critical conditions exist** —
Zalo payment down, Zalo OA refresh failed/stale, or a server/healthcheck ERROR —
without inbox spam.

## Constraints

- prod `make prod-deploy` = rebuild + restart. It does **not** run `db:init`, so a new
  table must self-create idempotently at API startup (`CREATE TABLE IF NOT EXISTS`),
  not rely on schema.sql being applied on deploy.
- Service boundaries: `services/workflows/` may import `shared/*` but not `services/*`.
  Alerting reuse therefore lives under `shared/` or is confined to the healthcheck.
- No `as X` on external data; explicit return types; `strict`.
- Reuse the existing, tested healthcheck classifier (`services/healthcheck/`) and its
  SMTP transport rather than sprinkling ad-hoc `sendMail` calls across services.

## Design

### Part 1 — Transient send failures become retryable (fixes ENOENT)

- `shared/zalo/auth.ts`: `getAccessToken()` no longer lets a missing/unreadable token
  file surface as raw `ENOENT`. The file read is wrapped and converted to a typed
  `ZaloApiError(-216, "Zalo token file missing/unreadable …", "oa")` — category `auth`,
  therefore `isRetryable`. `refreshTokens()` gets the same treatment with a clear
  "paste tokens from Zalo API Explorer" message when the file is absent.
- `shared/db/workflows.ts`:
  - `markEventFailed(id, error, meta?)` gains an optional `{ code, category }` that is
    persisted to `payload.error_code` / `payload.error_category` (backward compatible).
  - New `markEventForRetry(id, error, attempt, meta?)` sets `status='pending'` again,
    stores `payload.attempts`, `payload.error`, and optional code/category. The event
    is picked up on the next drain tick (natural ~5-min backoff).
- New `services/workflows/send-failure.ts` — `recordSendFailure(event, err)`:
  - reads the current attempt count from `event.payload`,
  - classifies the error: **retryable** = a `ZaloApiError` with `isRetryable`
    (auth / rate_limit / server) **or** a non-Zalo transient (ENOENT / network),
  - if retryable and `attempts + 1 < ZALO_SEND_MAX_ATTEMPTS` → `markEventForRetry`,
    otherwise → `markEventFailed` (terminal),
  - always records the ZBS numeric code + category when the error is a `ZaloApiError`.
- The three handlers' `catch` blocks call `recordSendFailure(event, err)` instead of
  `markEventFailed(event.id, error)`. The `msgId === null` guards (no phone, empty
  params, unregistered template) stay terminal — those don't fix themselves.

Result: a missing token file self-heals once the scheduler writes it; a `-137`/`-1124`
stays terminal (retrying wouldn't help) but is now recorded with its code.

### Part 2 — ZBS DATE validation + diagnosability (fixes/​hardens -1124)

- `services/workflows/message-formatters.ts`: export `isValidZbsDate(s)` — strict
  `^\d{2}/\d{2}/\d{4}$` **and** a real calendar date.
- `services/workflows/zalo-delivery.ts` `defaultZaloSend`: extend the existing empty-param
  pre-flight with a DATE-format check on the known type-11 params (`next_date`, `date`).
  A malformed date is refused **before** hitting Zalo (returns `null`, handler records a
  clear reason) instead of round-tripping into a `-1124`.
- Because `recordSendFailure` now persists `error_code`, any residual `-1124` lands in
  `payload.error_code = -1124` with Zalo's message — immediately diagnosable.

### Part 3 — Detect Zalo payment failures precisely

- `services/healthcheck/probes.ts`: `getZaloPaymentFailures24h()` counts failed
  messaging events in the last 24h whose persisted `error_code` is a ZBS **payment**
  code (`-137`, `-115`, `-126`, `-321`, `-320`), returning `{ count, lastDetail }`.
- `services/healthcheck/report.ts`: add `zalo.payment` to `HealthInput` and a
  `classifyZaloPayment` check → `down` when `count > 0`
  ("Zalo billing failing — N charge/balance failures in 24h: <detail>").

### Part 4 — Near-real-time critical alerting with dedup

- `config.ts` (`healthcheck` block): add `cron` (default `*/15 * * * *`) and
  `alertRepeatHours` (default `6`).
- `index-api.ts`: run the health job on `healthcheck.cron` (was daily) and call
  `ensureAlertStateTable()` once at startup. The Healthchecks.io ping still fires every
  run (its expected period should be set to ~30–60 min).
- New `services/healthcheck/alert-state.ts`:
  - `ensureAlertStateTable()` — idempotent `CREATE TABLE IF NOT EXISTS alert_state`.
  - Pure `decideAlerts(prevStates, checks, nowMs, repeatMs)` → `{ toAlert, recovered,
    nextStates }`:
    - a check that is `down` and was **not** already down → alert now,
    - a check still `down` whose last alert is older than `repeatMs` → re-alert,
    - a check that **was** down and is now ok/warn/absent → `recovered` notice,
    - otherwise silent.
  - `reconcileAlerts(report, nowMs, repeatMs)` — thin DB wrapper: load rows → `decideAlerts`
    → persist `nextStates` → return `{ toAlert, recovered }`.
- `services/healthcheck/render.ts`: alert email lists **only** `toAlert` details plus a
  "Recovered" section, then the full board (unchanged table).
- `services/healthcheck/run.ts` `runHealthReportJob`: snapshot → build report →
  `reconcileAlerts` → email iff `toAlert.length || recovered.length || forceEmail` →
  ping. Never throws.

`alert_state` schema (also added to `schema.sql` for dev/`prod-setup` parity):

```sql
CREATE TABLE IF NOT EXISTS alert_state (
  check_name      TEXT        PRIMARY KEY,
  severity        TEXT        NOT NULL,
  detail          TEXT,
  since           TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_alerted_at TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

### What this covers vs. the operator's asks

| Ask | Covered by |
|---|---|
| (a) `.secrets/zalo-tokens.json` missing → ENOENT again | Part 1 — sends now retry + heal; token-missing raises a typed retryable error and the `zalo-token` check already alerts "token missing". Manual file check becomes non-urgent. |
| (c) `-1124` date format | Part 2 — pre-send DATE validation + error-code diagnosability. |
| (c) `-137` charge failure | Part 3 — payment classifier from persisted codes. |
| Email me anytime these exist | Part 4 — 15-min deduped critical alerting (payment down, refresh failed/stale, service/server down all become `down` → alert). |

## Testing

Unit (pure, no DB): `isValidZbsDate`, `classifyZaloPayment`, `decideAlerts`
(new-down / re-alert / recovered / silent), `recordSendFailure` classification
(retryable vs terminal, attempt cap) with injected mark fns, render with recovered
section. Type-check + existing healthcheck/workflow unit suites must stay green.

## Out of scope / follow-ups

- clinic-0 auto-deploy timer (ops, tracked in production-deploy.md).
- Wiring app `logger.error` into a DB table for generic ERROR alerting — the current
  design treats "server failure" as service-down + probe-collection errors, which is
  the reliable signal available without a new log pipeline.
