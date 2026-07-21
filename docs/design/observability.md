---
name: design-observability
description: System 7 — the cross-cutting observability layer: structured correlated logs, metrics, layered health checks, and event-driven alerting that make every real fault loud.
---

# System 7 — Observability

> Status: TARGET-DESIGN (design of record, not current state)

**Read after [`readme.md`](readme.md) and [`data-and-contracts.md`](data-and-contracts.md).**

## Role

Observability is the cross-cutting system that wraps Systems 1–6. It owns no domain data and
sends no patient messages; it owns the answer to one question — *is every real fault loud?*
It delivers product goal #4 (**operators are never blind**): a crawler wedge, a run of failing
sends, a token that stopped refreshing, a DB that went away must each be **recorded loudly and
surfaced**, and a green board must mean "checked and healthy," never "couldn't check."

Three pillars carry that promise — **structured logs**, **metrics**, **health** — plus an
**alerting** layer that turns a fault into a page. Today the system is roughly one pillar of
three. The **health** pillar is genuinely good and stays largely intact
(`services/healthcheck/`): `report.ts` is pure, unit-testable classification on an `ok|warn|down`
ladder; `probes.ts` collects the live snapshot; `run.ts` runs the daily job, emails only when
something is `down`, and pings a dead-man's-switch every run (`run.ts:44,52`); scheduler
`liveness.ts` plus Docker autoheal restart a wedged container. Logs and metrics, by contrast,
barely exist. This doc keeps the good parts and names the two missing pillars plus the meta-rule
that makes the whole thing trustworthy.

## The core principle: fail-open on the request path, fail-loud on the record

Observability is the "loud" half of [`readme.md` §2.1](readme.md#2-design-principles-cross-cutting-binding-on-every-system).
A degraded dependency must not stop us serving the user (bookings still land, reads still
answer), **but** every swallowed fault must first increment a failure metric, emit a structured
error event, and — for outbound work — persist a retryable intent. "Handled" must never mean
"forgotten." Every `catch { return <benign default> }` that records nothing is the exact
anti-pattern this system exists to kill: `notifications.ts:25` (OBS-1), the probe collectors
(OBS-2), the log sink (OBS-5), the booking side-effects (REQ-1).

The corollary — the rule that governs everything below — is that **observability's own faults
must fail loud too**. A monitor that returns "all clear" when it could not actually check is
worse than no monitor: it manufactures false confidence. Fail-open belongs on the *request*
path; on the *record* — logs, metrics, health — the only safe default is loud.

## Pillar 1 — Structured logs  (cite readme §5.6)

**Target.** Every log line is a JSON object shaped by the `LogEvent` contract in
[`readme.md` §5.6](readme.md#56-structured-log--correlation-system-7) — `ts, level, service,
correlationId, event, …`, with a stable `event` name (`crawl.run.failed`, not a prose
sentence) and an `error` field carrying the `AppError` from
[`readme.md` §5.2](readme.md#52-domain-error-taxonomy-system-2-used-everywhere). One taxonomy is
logged, counted, and health-classified — never three ad-hoc string formats. A **`correlationId`
is generated per cron-run and per HTTP-request** and threaded through every downstream call —
crawl → workflow → outbox → Zalo — so one patient's whole journey is a single `grep`. Logs ship
**off-box** the boring way: Docker `json-file` logging with rotation on every container, and an
rclone sync of the rotated files to R2 riding the existing backup container (cheapest, no new
infra — see [`platform-and-deploy.md`](platform-and-deploy.md)). A dedicated log store was
considered and cut: at single-clinic volume, grep over synced JSON files answers every query
we have.

**Today (OBS-3, OBS-5).** `shared/logger.ts` formats **unstructured text** lines
(`logger.ts:19`) and appends them to `logs/app.log` **inside an ephemeral container**
(`logger.ts:25`) — gone on every redeploy, never shipped. There is no level threshold, no
`correlationId`, and the optional DB sink silently drops on failure (`logger.ts:51`,
`.catch(() => {})`). The logs are unqueryable, unjoinable across a workflow, and vanish exactly
when an incident review needs them.

## Pillar 2 — Metrics  (SQL views, not a metrics stack)

**Target.** No metrics library, no scrape endpoint, no push gateway. The append-only tables —
`scheduler_run_log`, `patient_workflow_events`, `zalo_messages`, plus `outbox_messages` —
already contain every number worth watching; the health probes recompute fail-rates from them
on demand today. The target names that pattern and commits to it: a small set of **SQL views**
over those tables, keyed on the `AppError` taxonomy so categories line up across pillars, with
the **health report + daily digest as the consumer** (the digest is the operator's trend
surface):

- `metrics_sends_24h` — sends attempted vs failed, by `AppError.kind` (over `zalo_messages`).
- `metrics_crawl_runs_24h` — run count, failure count, max/typical duration (over
  `scheduler_run_log`).
- `metrics_workflow_events_24h` — events by status (over `patient_workflow_events`).
- `metrics_outbox_backlog` — depth + oldest-pending age (over `outbox_messages`; a growing
  oldest-age is the earliest signal delivery is stuck).
- `metrics_db_errors_24h` — failures by pg SQLSTATE (over the structured-log sink's
  `error.code`).

**Why views** (matches the prior review's P2.3 call): a single-node, low-volume system with no
Prometheus to scrape gains nothing from an in-process counter registry except a dependency and
an unwatched port. The views version with the schema, are queryable ad hoc over SSH, and feed
the report + digest the operator already reads.

**Today (OBS-4).** No metrics of any kind; every question is a fresh hand-written SQL query
against live tables, and nothing trends day-over-day. **Traces** stay a deliberate non-goal: on
one small single-node VM with low volume, the threaded `correlationId` across structured logs
is the pragmatic substitute for a distributed tracer.

## Pillar 3 — Health  (liveness / readiness / report — cite readme §5.7)

Three layers, per [`readme.md` §5.7](readme.md#57-health-model-system-7):

- **Liveness** (per container, *exists — keep*). "Am I wedged?" `scheduler/liveness.ts` keys
  the wedge signal off the **absence** of a recent `scheduler_run_log` row — a hung run writes
  nothing, so it can't lie about having run — and a `503` from `/health/liveness` lets Docker
  autoheal restart it, with a self-throttling nightly reset.
- **Readiness** (per container, **new — fixes CRAWL-4**). "Did I complete a *first successful
  run*?" A boot crash-loop that never writes any run-log row is invisible to a wedge detector
  that keys on staleness of an existing row; an internal `/health/ready` that turns 200 on the
  first success makes that loud immediately, rather than waiting on Docker's `start_period`.
  Consumed by deploy-verification scripts, operators, and this report — **never** by the
  Docker healthcheck/autoheal, which would restart the scheduler mid-first-crawl (see
  [`platform-and-deploy.md`](platform-and-deploy.md)).
- **Report** (`/health/report`, *exists — one fix*). `buildHealthReport` classifies every
  dimension on the `ok|warn|down` ladder as pure, testable logic. One thoughtful detail worth
  preserving: the Zalo-token check keys off the **every-4h refresh cron succeeding**, not raw
  token expiry (`report.ts:92-96`) — a healthy token is always 21–25h out, so expiry alone can't
  distinguish healthy from failing. The **one required fix**: a probe that *cannot check* must
  classify **`down`, never a healthy default** (OBS-1/OBS-2, see Failure handling).

## Alerting  (event-driven + daily digest + dead-man's-switch)

Three channels, layered so nothing waits and nothing screams:

1. **Down-transition alerts (new) — a concrete loop, not a hand-wave.** An alert loop runs in
   `backend-scheduler`, **every 10 minutes**: build the health report, compare each dimension
   against its **persisted last state** (a `health_state` table — `dimension, state, since,
   last_alerted_at`; DDL owned by System 2), and alert **only on transition**. `ok/warn → down`
   fires immediately; `down → ok` fires a recovery note; a dimension that *stays* `down`
   re-alerts only after a suppression window (default 6 h), so a flapping check cannot flood
   the inbox. Any **outbox dead-letter** (System 4,
   [`delivery-and-outbox.md`](delivery-and-outbox.md)) rides the same loop — a new `dead` row
   is a `down` transition on the delivery dimension, and a permanently-failed send is a patient
   who won't hear back. This is the fix for OBS-6: the blind window shrinks from up to 21 h to
   ≤10 min, and persisting last-state means a scheduler restart can't re-fire every alert.
2. **Daily digest (keep).** The 07:00 VN job in `index-api.ts` emails the full board when
   anything is `down` (`run.ts:44`) — a quiet daily "here's the state," not the primary alarm.
3. **Dead-man's-switch (keep).** `pingHealthchecks()` fires **every run** (`run.ts:52`); if the
   whole box dies, Healthchecks.io alerts on the *missing* ping — the one failure our own
   monitor cannot self-report.

**Today (OBS-6).** Alerting is effectively (2) alone: a **once-daily poll over a 24h
aggregate** (`index-api.ts:668`, `report.ts:177`). A 10:00 send failure waits until **07:00 the
next day** unless it tips the ≥50% fail-rate line — up to a 21-hour blind window on a real
patient-facing fault. Event-driven transition alerts close it.

## What each system must emit  (a table: system → key log events + what they feed)

Every event below carries `correlationId`; every failure carries an `AppError`. The right-hand
column is where the numbers surface — a SQL view or a section of the health report; **the
consumer of every row is the health report + daily digest.** There is no separate metrics
dashboard.

| System | Key structured log `event`s | Feeds (SQL view / report section) |
|---|---|---|
| 1 Ingestion | `crawl.run.start` · `crawl.run.done` · `crawl.run.failed` · `crawl.item.rejected` | `metrics_crawl_runs_24h` (over `scheduler_run_log`); rejected-item count in the digest |
| 2 Data & Contracts | `db.query.failed{code}` · `parse.rejected{boundary}` | `metrics_db_errors_24h`; parse-reject count per boundary in the digest |
| 3 Workflow | `event.claimed` · `event.done` · `event.failed` · `event.skipped` · `reaper.reset` | `metrics_workflow_events_24h`; reaper-reset count in the digest |
| 4 Delivery | `outbox.claimed` · `outbox.sent` · `outbox.failed` · `outbox.dead` | `metrics_sends_24h` · `metrics_outbox_backlog` |
| 5 Public API | `api.request` · `booking.created` · `booking.enqueued` | Booking counts + trust-level (verified/unverified/anon) split in the digest |
| 6 Inbound Webhook | `webhook.event` · `webhook.rejected` | Accept/reject counts in the digest |
| 7 Observability | `health.report` · `health.transition` · `log.sink.dropped` | `health_state` transitions; log-drop count in the report |

## Failure handling  (the meta-rule: monitoring must never fail green — audit IDs)

> **The meta-rule.** A green board must mean **"checked and healthy," never "couldn't check."**
> Any probe, collector, or sink that fails must surface a **degraded** signal that classifies
> `down` — silence and healthy defaults are forbidden on the record.

This is the headline defect this system removes, and the audit register
([`../dev/audit.md`](../dev/audit.md)) names each instance:

- **OBS-2 (the headline).** `probes.ts:201-206` — every collector degrades to a *healthy*
  default on query failure (`{ delivered: 0, failed: 0 }`, `latestRunFailed: false`,
  `lastRun → null`). Health renders **green while its own data source is down**. *Fix:* each
  collector returns `{ value, degraded }`; any `degraded` classifies the dimension `down`.
- **OBS-1.** `notifications.ts:25` `catch { return false }` — a DB outage is indistinguishable
  from "operator muted notifications," so every workflow marks `skipped` and the board shows
  nothing wrong. *Fix:* return `{ value, degraded }`; treat degraded as `down`.
- **OBS-5.** `logger.ts:51` DB sink `.catch(() => {})` — the observability layer silently loses
  its own records. *Fix:* count drops and surface them as a degraded flag in the report.
- **OBS-7.** `auth.ts:225` — a corrupt token file reads identically to an absent one (both
  `null`), so `/health/zalo-token` reports "No token file" for a parse error. *Fix:* distinguish
  read-error from absent.
- **ERR-2.** **No `unhandledRejection` / `uncaughtException` handlers in any of the four
  entrypoints** (`index*.ts` — grep returns zero). Fire-and-forget rejections bypass the app
  logger entirely, and modern Node may terminate silently. *Fix:* register process-level
  handlers in every entrypoint that route to the structured logger, and `process.exit(1)` on an
  uncaught exception so autoheal + readiness catch the crash rather than a wedged half-alive
  process.
- **ERR-8.** `scheduler.ts:149-362` — **9 un-`catch`'d `void insertSchedulerRun(...)`**. The
  append-only run-log heartbeat that liveness and health *trust* can vanish as an unhandled
  rejection: a run that happened looks like it never did. *Fix:* `.catch(log)` each, and alert
  on a run-log write failure.
- **CRAWL-4.** Boot crash-loop invisible to wedge detection → the **readiness gate** above.

The audit-grade backbone under all of this is the set of **append-only** records —
`scheduler_run_log`, the event log, `zalo_messages` — that a failed job cannot rewrite to hide
itself. Observability's job is to make those records loud, join them by `correlationId`, and
never let its own machinery convert an unknown into an "OK."

## Stack

`pino` (structured JSON logs) · Postgres SQL views (the metrics source — no metrics library) ·
`nodemailer` (alert email, already present) · **Healthchecks.io** (dead-man's-switch) · Docker
`json-file` logging + rotation with rclone sync to **Cloudflare R2** as the log sink · **SMTP**
for mail. New dependency this system introduces: **`pino`**; everything else is already in the
stack.

## Current vs Target

| Today | Target |
|---|---|
| Unstructured text to `logs/app.log` in an ephemeral container (OBS-3) | `pino` JSON via the `LogEvent` shape ([§5.6](readme.md#56-structured-log--correlation-system-7)) |
| No `correlationId`; a workflow can't be joined across services | `correlationId` per cron-run / per request, threaded crawl→workflow→outbox→Zalo |
| Logs die on redeploy, never shipped | `json-file` + rotation; rclone syncs rotated logs to R2 |
| No metrics at all (OBS-4) | SQL views over the event tables, folded into report + digest |
| Fail-rate recomputed on demand from rows | Named SQL views over the same rows; the digest is the trend surface |
| Probes degrade to a **healthy** default (OBS-1/2/5/7) | Probe-can't-check ⇒ `down`; `{value, degraded}` everywhere |
| Alerting = once-daily 24h-aggregate poll (OBS-6) | 10-min transition loop in the scheduler (`health_state`) + digest + dead-man's-switch |
| No process-level handlers in 4 entrypoints (ERR-2) | `unhandledRejection`/`uncaughtException` → logger + non-zero exit |
| 9 fire-and-forget run-log writes (ERR-8) | `.catch(log)` each; alert on run-log write failure |
| Boot crash-loop invisible (CRAWL-4) | Readiness gate on first successful run |
| Liveness + autoheal · pure `report.ts` ladder · token-off-cron check · daily email · Healthchecks ping | **Unchanged — already correct** |

**Cross-links:** [`readme.md`](readme.md) · [`data-and-contracts.md`](data-and-contracts.md)
(the `AppError` / `LogEvent` contracts) · [`workflow-orchestration.md`](workflow-orchestration.md)
(reaper + event metrics) · [`delivery-and-outbox.md`](delivery-and-outbox.md) (dead-letter
alerts, outbox depth) · [`platform-and-deploy.md`](platform-and-deploy.md) (autoheal, backup
container, log shipping) · [`../dev/audit.md`](../dev/audit.md) (OBS-1…7, ERR-2/8, CRAWL-4).
