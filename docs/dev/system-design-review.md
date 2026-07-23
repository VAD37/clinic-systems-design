---
name: system-design-review
description: Senior-level system-design & reliability review of clinic-backend — observability, error model, data contracts, delivery guarantees, and a prioritized remediation roadmap. Framed by DDIA + Understanding Distributed Systems.
---

# System Design Review — clinic-backend

> Status: HISTORICAL — point-in-time review (2026-07). Actionable findings are tracked in [`audit.md`](audit.md) and [`must-fix.md`](must-fix.md); the narrative here is not updated as fixes land.

_A staff-level reliability & data-design audit. Every claim is anchored to `file:line`.
Framing borrowed from Kleppmann, **Designing Data-Intensive Applications** (DDIA), and
Vitillo, **Understanding Distributed Systems** (UDS)._

> **Reviewer's one-line verdict.** This is not a greenfield "no observability" system.
> Someone already fought real production fires and left good scar tissue — typed Zalo
> errors, an append-intended event table, a dead-man's-switch health report, and a
> liveness→autoheal loop born from a lock that *"pinned for 33 days"*
> (`services/scheduler/liveness.ts:14`). The real problems are one level deeper than
> "add logging": **you have monitoring, not observability; your error model is bimodal;
> your domain types are structurally weak; and your delivery semantics are undefined.**

---

## 0. How to read this

The requester's four complaints, restated honestly against the code:

| Complaint | Reality after reading the code | Verdict |
|---|---|---|
| "No log event system, errors silently wrapped" | Logging **exists** (`shared/logger.ts`) but it emits **unstructured text lines to a file inside an ephemeral container**, with a best-effort DB sink that drops on failure (`logger.ts:51`). It is *logging*, not a queryable *event stream*. Errors are indeed flattened to strings at the first wrapper. | **Half-true — real gap, wrong diagnosis** |
| "No health check / no notification when a module (e.g. Playwright) goes bad" | A genuine, thoughtful health system **exists**: `services/healthcheck/` + `services/scheduler/liveness.ts` + a Healthchecks.io dead-man's-switch (`services/healthcheck/run.ts:52`) + Docker autoheal. | **Outdated — this was built** |
| "We don't know if a module works as intended / is the best solution" | Correct in spirit: there are **no metrics, no traces, no per-attempt history**, and the monitoring **fails green** when its own data source is down (`healthcheck/probes.ts:201-206`). You can see *up/down*, not *how well* or *why*. | **True — the deepest gap** |
| "Data types not treated as the core; error/data handling between modules undesigned" | Half the boundaries are real gates (`Insert = Omit<Row>`, `parseEventPayload`, `validateAppointmentBody`); the other half are **fiction asserted with `as`** (crawler DOM, Zalo/NocoDB/XHR responses), and **every ID is a bare `string`**. | **True — high-leverage fix** |

### The senior judgment that scopes everything below

Both books have a **scalability** half and a **reliability/maintainability** half.
**This system's data is not intensive.** One clinic. Low write volume. A 5-minute crawl,
a handful of Zalo sends per day, a `pg.Pool` capped at `max: 5` (`db/client.ts:22`).

So the DDIA/UDS lessons that apply here are the **reliability & maintainability** ones —
*fault tolerance, idempotency, encoding/evolution, observability*. The **scalability**
ones (partitioning, replication, consensus, Kafka) **do not apply and must not be
cargo-culted in.** A junior reads "Designing Data-Intensive Applications" and adds Kafka.
A senior reads the same book and says: *your data isn't the problem — your fault-handling
is.* Everything in §6 (the roadmap) is deliberately small, boring, and single-node.

---

## 1. What is already right (don't rebuild these)

Credit first, because a review that ignores existing work gets ignored back.

- **Zalo error taxonomy is exemplary** (`shared/zalo/errors.ts`). A full code registry per
  API surface, semantic `ZaloErrorCategory` (`auth`/`rate_limit`/`quota`/`delivery`/…),
  and `isRetryable`/`isAuthError` predicates (`errors.ts:290`). **This is the pattern the
  rest of the codebase should copy.** It is a textbook "make faults typed so callers can
  decide" (DDIA Ch1: faults, not failures).
- **Health/liveness design is thoughtful.** The Zalo-token alert keys off *whether the
  every-4h refresh cron is succeeding*, not off raw token expiry — because a healthy token
  is always 21–25h out and expiry alone can't distinguish healthy from failing
  (`healthcheck/report.ts:92-96`). The nightly restart is **self-throttling** via an uptime
  floor so it can't loop (`liveness.ts:64-68`). That is real operational maturity.
- **Idempotent writes throughout.** Every upsert is `ON CONFLICT DO UPDATE` with
  `COALESCE/NULLIF` guards (`db-sync/upsert-patients.ts:37,74`,
  `upsert-prescriptions.ts:46,92`); `createWorkflowEvent` is `ON CONFLICT DO NOTHING`
  (`shared/db/workflows.ts:69`) behind a `UNIQUE(workflow_id, prescription_code,
  event_type)` (`db/schema.sql:239`). A crashed crawl resumes without double-writing.
- **Crawler self-heal is layered.** Per-job wall-clock guard releases the lock and
  force-closes the browser (`services/scheduler/crawler-guard.ts:31-40`); idempotent
  `closeBrowser` nulls its singletons *first* so a wedged Chromium can't be handed back
  (`vietmis-crawler/browser.ts:44-46`); Docker autoheal is the backstop when even
  `closeBrowser` hangs. The 33-day-lock class of bug is genuinely fixed.
- **The API-in and workflow-payload boundaries are real gates.** `validateAppointmentBody`
  (`index-api.ts:314`), `isWorkingHours`/`isClinicHoursOverride` (`index-api.ts:297,303`,
  parse-`unknown`-then-narrow at `:435`), `parseEventPayload` (`event-schemas.ts:33`), and
  the pure `parse-utils` validators (null-on-failure, control-char stripping) are correct.
- **Token file writes are atomic** (tmp + `rename`, `shared/zalo/auth.ts:65-75`) — no
  torn-read race between the scheduler (sole writer) and the API (reader). One genuinely
  solved distributed problem.

Keep all of the above. The rest of this document is about the gaps *between* these islands.

---

## 2. Finding 1 — You have monitoring, not observability

UDS (Observability chapter) frames it as **three pillars: logs, metrics, traces.**
You have ~1.2 of the three, and the health layer is a periodic **poll**, not a stream.

### 2.1 Logs are text lines in a disappearing box

`shared/logger.ts` writes `"[ts] LEVEL [service] message {meta}"` to `logs/app.log`
(`logger.ts:19,25`) and `console.log`. Problems:

- **Not structured.** A human-formatted line, not JSON. You cannot query
  "all `error` events for `zalo_user_id=X` in the last hour" without regex-grepping a flat
  file. There is no level *filter* — `info`/`warn`/`error` all take the same path
  (`logger.ts:57-61`).
- **No correlation / trace id.** Nothing threads a single patient's reminder across
  `crawler → workflows → shared/zalo → db`. When a message goes missing you cannot
  reconstruct its path; you can only find isolated lines.
- **Lives inside an ephemeral container.** Prod containers are `dist`-only
  (`docs/operations/troubleshooting.md:119`); `logs/app.log` is written into the container FS and
  is gone on the next `docker compose up`/redeploy. There is **no log shipping**.
- **The observability layer has its own silent-failure mode.** The optional DB log sink is
  fire-and-forget with an empty catch (`logger.ts:51`, comment: *"silently skip"*). If the
  DB log leg breaks, you lose that channel invisibly.

### 2.2 There are no metrics and no traces

No `prom-client`, no OpenTelemetry, no StatsD anywhere (confirmed against
`backend/package.json` — the entire observability stack is `nodemailer` + hand-rolled).
Consequences:

- No rates, no latency histograms, no trend lines. The health report **recomputes**
  a 24h Zalo fail-rate from event rows on demand (`healthcheck/probes.ts:119-135`) because
  there is no counter to read.
- "Is the crawler getting slower?" "Is the Zalo fail-rate creeping up over a week?" are
  unanswerable without ad-hoc SQL.

### 2.3 The sharpest problem: **the monitoring fails green**

This is the one to fix first, because a monitor that lies is worse than no monitor.

- `shared/db/notifications.ts:25` — `catch { return false }`. A **DB outage** returns the
  same `false` as *"operator turned notifications off."* Every workflow then marks events
  `skipped` and the health board shows nothing wrong.
- `healthcheck/probes.ts:201-206` — each collector degrades to a **healthy-looking
  default** on failure: `getZalo24hCounts().catch(() => ({delivered:0, failed:0}))`,
  `getZaloRefreshStatus().catch(() => ({latestRunFailed:false}))`. If the probe's own query
  fails, the report renders **green while its data source is down.**
- `shared/zalo/auth.ts:225` — `getTokenExpiry()` `catch { return null }`; a *corrupt* token
  file is reported identically to *"no token file"* by `/health/zalo-token`
  (`index-scheduler.ts:30`).

DDIA Ch1's definition of reliability is *tolerating faults* — but tolerating a fault
**silently** and *concealing it from the operator* are different things. The system
conflates them: it fails safe for **availability** (correct — bookings must land) but also
fails silent for **observability** (wrong — nobody learns). See §5 for the unifying fix.

### 2.4 Health is a once-daily poll, not event-driven

`runHealthReportJob` runs at 07:00 VN (`index-api.ts:668`) and emails only on `down`
(`healthcheck/run.ts:44`). A Zalo send that fails at 10:00 waits until the next morning
unless it happens to tip the 24h fail-rate ≥ 50% (`report.ts:177`). There is no alert on
the *event* of a failure — only on a daily aggregate crossing a threshold.

---

## 3. Finding 2 — The error model is bimodal and lossy

One boundary (Zalo) is beautifully typed. Everywhere else, error information is destroyed
at the first wrapper. DDIA's whole "faults" framing depends on faults being *distinguishable
so a caller can decide what to do*; here they are homogenized into strings.

### 3.1 Rich errors flattened to `String(err)`

`assertZaloSuccess` throws a `ZaloApiError` carrying `code`, `category`, `isRetryable`
(`errors.ts:309`). Every workflow handler immediately throws that information away:

- `handle-prescription-delivery.ts:137`, `handle-return-reminder.ts:112`,
  `handle-post-checkup.ts:93` — `err instanceof Error ? err.message : String(err)` →
  `markEventFailed(id, error)`. A **transient** rate-limit (`-32`) is persisted *identically*
  to a **permanent** template/permission error. Nothing downstream can ever decide "retry
  this one, not that one." (This directly enables the "`failed` is terminal" defect in §5.)
- `handle-prescription-delivery.ts:127` collapses two distinct causes — *no phone* vs
  *template not registered* — into one opaque string `"no phone or template not registered"`.

### 3.2 The generic wrapper discards Postgres error codes

`db/client.ts:47` — `throw new Error(\`DB query failed: ${msg}\nSQL: …\`)`. `pg` errors
carry a `.code` (`23505` unique-violation, `23503` FK-violation, `40P01` deadlock,
`57014` statement-timeout). Re-wrapping as a plain `Error` **erases the code**, so no
caller can tell a retryable deadlock from a permanent constraint breach.

### 3.3 `runService` returns `{ok:false}` that callers ignore

`runService` never throws — it returns `{ok, durationMs, error}` (`shared/runner.ts:29`).
That is fine *if the result is checked*. It frequently isn't:

- `services/crawler/index.ts:53,70,83,93,106,119,132,145` — **all 8 CLI actions** discard
  the result. The outer `fn().catch()` at `:189` never fires (runService already swallowed
  the throw), so **a failed `migrate:patients` / `refresh:prescriptions` / integrity-check
  exits 0 and prints nothing about the failure.** The operator's primary data-sync tooling
  cannot report its own failure. *This is the single largest operational blind spot.*
- `services/zalo/webhook.ts:65` — result discarded; a failing admin command is only logged,
  and the webhook already returned `200`.
- *(Correct counter-examples, for contrast: `run-once.ts:92` checks `if (!result.ok)
  process.exit(1)`; `scheduler.ts` feeds `result.ok` into `insertSchedulerRun`.)*

### 3.4 No process-level backstop

**Zero `unhandledRejection` / `uncaughtException` handlers** across all four entrypoints
(`index.ts`, `index-api.ts`, `index-scheduler.ts`, `index-zalo.ts` — grep returns nothing).
Combined with the many fire-and-forget promises (§5.4), a rejection escapes into Node's
default handler — printed raw, *not* through the app logger, and on modern Node it can
terminate the process instead of being recorded.

### 3.5 There is no domain error taxonomy and no `Result` type

Outside `shared/zalo/errors.ts`, faults have no types. A crawl failure, a parse failure, a
DB failure, and a delivery failure all reach the scheduler as an indistinguishable string.
There is no `Result<T, E>` / tagged-union return anywhere, so functions signal failure by
`throw` **or** by returning `null`/`[]`/`false` — and those two conventions are mixed
(see §4.4), which is how "empty" and "failed" get conflated.

---

## 4. Finding 3 — Data types that lie

`shared/schema.ts` is nominated as the single source of truth (`AGENTS.md:2`). Its
*declarations* are strong; its *boundaries* leak. DDIA Ch4 (Encoding & Evolution) is the
lens: the question is not "do we have types" but "does the runtime data actually match the
type at every boundary it crosses."

### 4.1 Load-bearing (the types that hold)

- The `Insert = Omit<Row, "id" | …>` family (14+ of them, e.g. `schema.ts:242,273,456,476`)
  genuinely prevents callers from setting DB-assigned columns. Strongest part of the design.
- SQL-side coercion guards keep malformed data out of columns: bad date → `NULL` (never
  `NOW()`) via regex-gated `to_timestamp` (`upsert-prescriptions.ts:33-38`); `parse-utils`
  validators reject `NaN`/non-integers before SQL.

### 4.2 Decorative — every identifier is a bare `string`

`patient_code`, `client_id`, `phone_normalized`, `zalo_user_id`, `prescription_code`
(`schema.ts:220,221,228,561,258`) are all `string`. At compile time a `BN…` patient code, a
`DT…` prescription code, a phone number, and an arbitrary string are **fully
interchangeable** — swap two arguments and the compiler is silent. The `BN…`/`DT…` contract
exists only in comments + *optional* runtime regex (`parse-utils.ts:174-185`).

This is the highest-ROI type change available: **branded IDs.**

```ts
type PatientCode = string & { readonly __brand: "PatientCode" };
type PrescriptionCode = string & { readonly __brand: "PrescriptionCode" };
type Phone = string & { readonly __brand: "Phone" };
```

Cost: a handful of smart constructors (the regex validators already exist). Payoff: a whole
class of "passed the wrong id" bug becomes a compile error — DDIA/UDS's "make illegal states
unrepresentable" applied to the identifiers that thread the entire domain.

### 4.3 Decorative — external boundaries are `as`-asserted fiction

The CLAUDE.md rule (`CLAUDE.md:137`) forbids `as X` on external data. It is violated at
exactly the boundaries that matter most:

| Boundary | Site | What's trusted with no runtime check |
|---|---|---|
| Crawler DOM | `vietmis-crawler/prescriptions.ts:174`, `medicines.ts:99`, `activities.ts:85` (`any[]`) | Scraped fields asserted onto `Crawler*` structs. **Vietmis changes its HTML → the type and the object silently diverge.** |
| Zalo webhook | `services/zalo/webhook.ts:44,47` | `event.event_name`/`message.text` cast field-by-field, truthiness only |
| Zalo Graph | `services/zalo/verify-token.ts:54` | `JSON.parse(rawText) as ZaloGraphProfile` — only `.error` checked; `id`/`name` flow into `miniapp_appointments.zalo_user_id` |
| NocoDB / XHR | `db-sync/noco-client.ts:29`, `vietmis-crawler/intercept.ts:35` | whole response cast to a generic `T` |
| DB free-text → union | `shared/db/scheduler-log.ts:48` | `row.job_name as JobName` — any stray value becomes a "valid" member of the 11-value union |
| Crawler seam | `services/crawler/single.ts:96` (`as unknown as`), `:230` (`as never`) | escape hatches that mask a structural mismatch |

The fix is the pattern you already wrote once: **`parseEventPayload` (`event-schemas.ts:33`)
is the model** — takes `unknown`, guards shape, handles legacy formats, throws/returns null
on mismatch. Every row in that table should get an equivalent parse function; none of them
should be an `as`.

### 4.4 Silent coercions worth flagging

- **Money misparse.** `parsePrice` (`crawler/medicines.ts:32`) does
  `raw.replace(/[^\d.]/g,"")` then `parseFloat`. Dot-grouped Vietnamese input `"1.234.567"`
  → `"1.234567"` → `parseFloat` = **`1.234`**. A price is silently off by six orders of
  magnitude, stored as `number | null` with no sanity bound.
- **Date rollover.** `parseViDate` accepts day `1–31` without month-specific bounds
  (`parse-utils.ts:31`), so `31/02/2026` rolls over via `Date.UTC` rather than being
  rejected.
- **Intentional blanking dropped.** `COALESCE(NULLIF(EXCLUDED.x,''), existing)`
  (`upsert-patients.ts:42`) means clearing a field is silently ignored (old value kept) —
  documented for phone, but a general "you cannot blank a field via re-scrape" trap.

### 4.5 The docs lie too (same disease, different surface)

Single-source-of-truth erodes without enforcement. Live drift already exists:
`architecture.md:82-88` (note: `architecture.md` was later deleted/superseded by
`docs/architecture/overview.md`) lists cron jobs (`cron-sync-patients`, `cron-poll-new-patients`)
and DB toggles that **no longer exist** — the live scheduler runs different job names with
no DB override (`services/scheduler/AGENTS.md`, `CLAUDE.md`). `healthcheck/probes.ts:23`
notes the schema comment still says `appointment_reminder` while the code emits
`return_reminder`. Types and docs both drift when nothing verifies them at the boundary.

---

## 5. Finding 4 — Delivery guarantees are undefined

This is the DDIA Ch11–12 material (event logs, exactly-once, the outbox pattern). The
patient-notification pipeline is an event-driven state machine whose failure semantics were
never specified — so they are whatever the code happens to do, and what it happens to do is
**lose messages silently.** Two independent audits (delivery + crawler) converged on the
same three defects, which is strong signal.

### 5.1 The state machine leaks in three places

Sequence per stage: `pending → running → [Zalo send] → done`, then create-next-event.
`markEventRunning` commits first (`shared/db/workflows.ts:186`), send happens
(`handle-prescription-delivery.ts:114`), then `markEventDone` (`:133`), then the next event
is created (`:168`). The drainer selects **only** `status='pending'`
(`shared/db/workflows.ts:150`). Failure modes:

1. **`running` orphan (crash mid-handler).** Send succeeds, process dies before
   `markEventDone` → row stuck `running` forever. Nothing resets `running → pending` (grep:
   no reaper). The message may have gone out, but the **cycle stalls** — the next stage is
   never created. Effectively *at-most-once via a `running` latch*; the failure is a **lost
   downstream cycle.**
2. **`failed` is terminal.** `markEventFailed` (`workflows.ts:200`) is a dead end — no
   retry, no `attempts` column, no dead-letter, no alert. Any transient error (Zalo 5xx,
   rate-limit, token blip, a momentary DB failure *during `markEventDone` itself*)
   permanently drops that stage **and everything downstream of it.**
3. **`skipped` dead-ends the cycle.** If `notifications_enabled` is off (or a stale/orphan
   guard trips) when `prescription_delivery` fires, the event is `skipped` and the
   `return_reminder` event is **never created** (`handle-prescription-delivery.ts:63-67`
   returns before the create at `:168`). Re-enabling notifications later does **not**
   resurrect the cycle — there is no pending row to fire.

Plus a fourth, from the crawler seam:

4. **"Exists in DB" ≠ "delivery event created."** The incremental refresh treats "code not
   in `existingCodes`" as "new" (`incremental-prescription-refresh.ts:136`). If the process
   dies after `syncOnePrescription` (`:166`) but before `createWorkflowEvent` (`:192`), the
   rerun sees the code as already-persisted, filters it out, and **the `prescription_delivery`
   event is never created.** The prescription lands; the patient never hears about it.

### 5.2 Logging-after-send can record a delivered message as failed

`logMessage` runs **after** `assertZaloSuccess` in every sender (`shared/zalo/send.ts:133→136`).
If the Zalo POST succeeds but the `zalo_messages` INSERT then throws (DB blip), the sender
throws → handler catch → `markEventFailed`. Result: **the patient received the message, the
system recorded it as a permanent failure, and — per §5.1(2) — it is never retried.** Also,
failed/attempted sends leave **no `zalo_messages` row at all** (logging is only on the
success path), so the message audit trail is success-only.

### 5.3 History is overwritten, not appended

`patient_workflow_events` is *documented* as an "append-only event log" (`db/schema.sql:224`)
but status is **`UPDATE`d in place** (`workflows.ts:186,193,200,211`). A `running → failed`
overwrite loses the prior state; only the latest error string survives. You can read a
stage's *final disposition*, not its *attempt timeline*. `scheduler_run_log` **is** genuinely
append-only (`shared/db/scheduler-log.ts:15`) but stores only per-run aggregate counts, not
per-patient detail — and for ZBS phone sends the `zalo_messages` row has no patient/event
linkage (`send.ts:136`), so you cannot reliably answer *"what happened to patient X's
reminder?"* end to end.

### 5.4 Fire-and-forget on the request path

`index-api.ts` fires the patient-visible confirmation and admin notify **after** replying
`201`, as `void … .catch(log)` (`index-api.ts:620,634`; also phone-persist `:497`, contact
`:240`). The booking is saved and the client is told "success," but the confirmation Zalo
message can fail with only a log line to show for it. This is the same class as the mini-app
partial-success masking already documented (`docs/operations/troubleshooting.md:87`). The correct
pattern is the **transactional outbox** (DDIA Ch12): write the intent to an outbox row in the
same transaction as the booking, and let a durable worker deliver it with retries.

### 5.5 Single-instance assumption is load-bearing

The crawler lock is **in-memory only** (`services/scheduler/lock.ts`). Correct for one
container (a crash discards lock state cleanly — the 33-day pin is fixed). But there is **no
cross-process guard**: `getPendingEvents` uses a plain `SELECT` with no `FOR UPDATE SKIP
LOCKED` (`workflows.ts:137`), `markEventRunning` is an unconditional `UPDATE` not a
compare-and-swap on `status='pending'` (`:186`), and `sendTemplate` uses a per-call
`tracking_id: clinic_${Date.now()}` (`send.ts:130`) so Zalo won't dedup. **A second
scheduler instance would double-send and run overlapping crawls.** Fine today; document it
as a hard constraint, because it is invisible until the day someone scales to two replicas.

---

## 6. Finding 5 — Crawler reliability (mostly good, three real edges)

The crawl path is hardened (see §1). Remaining edges, in priority order:

1. **Transient failures don't retry, anywhere.** No exponential backoff exists in the
   codebase. A nav blip in *run setup* — `checkActivityChanged` (`incremental-prescription-refresh.ts:109`)
   or `goToPrescriptionListPage`/`getPageCount` (`:117-120`), which sit *outside* the
   per-item try — throws to the guard and **fails the entire run**; recovery waits for the
   next 5-min tick. Zalo auth retries exactly once with no backoff (`client.ts:94`); a
   rate-limit (`-32`) is not retried at all.
2. **Unbounded `page.evaluate` / `locator.count()`.** These have no per-call timeout
   (`page-helpers.ts:60,84,…`); most load-bearing is the in-browser `g.fetch("/ajaxh.axd")`
   at `activities.ts:77` — the *first* network call of every incremental run — with no
   timeout. A hang there is caught only by the 10-minute job guard, and if `closeBrowser`
   itself hangs, recovery falls all the way through to the 45-minute liveness→autoheal
   restart. The `browser.ts:33` context defaults (nav 60s, action 30s) cover `goto`/`click`
   but **not** `evaluate`/`count`.
3. **A persistently-failing-but-not-hanging refresh is invisible to the health layer by
   design.** It writes `ok=false` rows every tick, so it is *not* wedged (`liveness.ts:49`)
   and never restarted (correct — a restart wouldn't fix it). But that means the failure
   surfaces *only* in `error_msg`/logs, which — per §2 — are unqueryable and unshipped. The
   detection gap and the observability gap compound here.

---

## 7. The unifying diagnosis: fail-silent on *both* axes

Every finding above is one philosophy applied in one wrong place. This system was
(correctly) designed to **fail-open on the request path** — bookings must land even when
Zalo is geo-blocked, Redis is down, or a send fails (`troubleshooting.md:48,87`; the soft-auth
and partial-success trade-offs are deliberate and *right* for a clinic that cannot lose a
booking).

The mistake is that it **also fails-silent on the observability path.** Fail-open and
fail-quiet got fused into one reflex — `catch { return null }`, `void …catch(log)`,
`{failed:0}` defaults — so the same instinct that keeps bookings landing *also* keeps the
operator blind.

**The fix is to split the two axes:** keep failing open on the request path, but **fail
loud on the record.** Concretely — a caught fault should still (a) increment a failure
metric, (b) log a structured event with a correlation id, and (c) for delivery, land in a
retryable outbox — *before* the code swallows it to keep the user moving. Right now (a),
(b), and (c) don't exist, so "handled" means "forgotten."

---

## 8. Prioritized roadmap

Ordered by (impact ÷ effort). Each item is single-node and boring on purpose.

### P0 — cheap, high-impact, do this week

1. **Add `process.on('unhandledRejection'|'uncaughtException')` to all four entrypoints**,
   routing through `logger.error` + a non-zero exit for uncaught. Removes the §3.4 backstop
   gap. *~1 hour.*
2. **Make failed/orphaned workflow events recoverable.** Add an `attempts` column; a reaper
   that resets `running` older than N minutes → `pending` (fixes §5.1(1)); a bounded retry
   for `failed` events whose stored error was *retryable* (needs §P1.1). Add a daily-maintenance
   check that **alerts** on any event `failed`/`skipped`-stuck > 24h. *~1 day.*
3. **Preserve `pg` error codes** in `db/client.ts:47` — attach `.code`/`.constraint` to the
   re-thrown error instead of stringifying. *~1 hour.*
4. **Stop the monitoring from failing green.** In `notifications.ts:25` and
   `healthcheck/probes.ts:201-206`, distinguish "dependency down" from "empty/false" — return
   a typed `{value, degraded:true}` or let the probe report `down` instead of a healthy
   default. A green board must mean "checked and healthy," never "couldn't check." *~half day.*
5. **Check the 8 `runService` results in `crawler/index.ts`** — `process.exit(1)` on
   `!ok`. Stops data-sync jobs from exiting 0 on failure. *~1 hour.*

### P1 — high-leverage, this month

1. **A domain error taxonomy modeled on `shared/zalo/errors.ts`** — `CrawlError` /
   `ParseError` / `DbError` / `DeliveryError`, each with a `retryable` flag; stop flattening
   `ZaloApiError` into a string at `markEventFailed` (persist `category`/`code`/`retryable`
   in `payload`). Unlocks P0.2's smart retry.
2. **Branded ID types** (`PatientCode`/`PrescriptionCode`/`Phone`/`ZaloUserId`) with smart
   constructors reusing the existing regex validators (§4.2).
3. **Parse, don't cast, every external boundary** — one `parse*` per row/response modeled on
   `parseEventPayload`, replacing the `as` sites in the §4.3 table. Start with the two that
   reach the DB: `verify-token.ts:54` (Zalo profile → `zalo_user_id`) and the crawler DOM
   structs.
4. **Structured JSON logger + correlation id.** Swap `logger.ts`'s string format for JSON
   lines and thread a `runId`/`correlationId` (generate at the top of each cron run and each
   HTTP request; the `runService` name is already there). Adopt `pino` or keep hand-rolled —
   the format matters more than the library. *This is the requester's "log event system,"
   done right.*
5. **Fix `parsePrice`** to handle Vietnamese digit grouping + a sanity bound (§4.4).

### P2 — when the above is bedded in

1. **Transactional outbox for outbound sends** (§5.4) — the booking-confirmation and
   workflow sends become outbox rows written in the booking's transaction, drained by a
   durable retrying worker. Turns fire-and-forget into at-least-once with an audit trail.
2. **Ship logs off-box** (anything: Loki, a file sync to R2 alongside the existing backup
   container, even `docker logs` → a volume). Unqueryable logs in an ephemeral container are
   the ceiling on every incident investigation.
3. **A handful of metrics counters** — sends attempted/failed by category, crawl duration,
   events by status. The append-only event table is already 80% of a metrics source; expose
   it.
4. **Event-driven alerting** (§2.4) — alert on the *failure event*, not only the daily
   aggregate.

### Explicitly do NOT do

- **Do not add Kafka / a message queue / partitioning / replication.** The data is not
  intensive (§0). The outbox in P2.1 is a Postgres table, not a broker.
- **Do not rebuild the health check** — it exists and is good (§1). Extend it (P0.4, P2.4),
  don't replace it.
- **Do not "fix" the deliberate fail-open trade-offs** (soft-auth on `/appointments`,
  mini-app partial-success) — those are operator decisions (`troubleshooting.md:48,87`).
  Make them *observable*, not strict.

---

## 9. Scorecard

| Dimension (DDIA/UDS) | Grade | One-line |
|---|---|---|
| Fault tolerance (crawl) | **B+** | Idempotent, isolated, self-healing; no retry/backoff on setup |
| Fault tolerance (delivery) | **D** | `failed`/`running`/`skipped` all silently drop the cycle; no retry |
| Observability — logs | **C-** | Exists but unstructured, uncorrelated, unshipped, ephemeral |
| Observability — metrics | **F** | None |
| Observability — traces | **F** | None; no correlation id |
| Health checking | **A-** | Thoughtful, self-throttling — but polls daily and can fail green |
| Error model | **C** | One exemplary boundary (Zalo); lossy/stringly everywhere else |
| Data contracts — declarations | **B+** | `Insert = Omit<Row>`, distinct crawler/DB types |
| Data contracts — boundaries | **D+** | Bare-string IDs; external data `as`-asserted; no validation lib |
| Encoding & evolution | **B** | JSONB schema-on-read + legacy handling is real; docs/types drift |
| Scalability | **n/a** | Correctly single-node; do not over-build |

---

_Appendix: every `file:line` in this document was verified against the tree at the time of
review. Where a line has shifted, the surrounding function name is the stable anchor._
