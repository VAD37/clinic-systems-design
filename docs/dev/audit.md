---
name: audit
description: Concrete issue register from the 2026 system-design review — every defect with severity, file:line, failure mode, and fix pointer. Companion to system-design-review.md (narrative) and docs/design/ (target architecture).
---

# Issue Register — clinic-backend audit

> Status: CURRENT — issue register from the 2026-07 review. Per-ID fixed-in-code verification is pending (resilience-roadmap Phase B); planning-level rollup lives in [`must-fix.md`](must-fix.md).

Actionable defect list backing [`system-design-review.md`](system-design-review.md) (the narrative)
and [`../design/readme.md`](../design/readme.md) (the target architecture that closes these).

**Severity key:** `S1` patient-visible data/message loss · `S2` operator blind to a real fault ·
`S3` correctness/maintainability risk · `S4` minor / latent.

**Status key:** `open` (unaddressed) · every row below was `open` at review time. **Note (2026-07-23):** the outbox cluster (DEL-2, DEL-4, DEL-5, REQ-1, ERR-3, ERR-4) has since been resolved in code — the blanket "all open" no longer holds; see the per-row `**[RESOLVED …]**` stamps.

Issue IDs are stable — reference them in commits (`fix(DEL-1): …`) and in the design docs.

---

## DELIVERY & STATE MACHINE (`DEL`)

| ID | Sev | Where | Failure mode | Fix pointer |
|---|---|---|---|---|
| DEL-1 | S1 | `shared/db/workflows.ts:186` vs `:150`; `handle-prescription-delivery.ts:54` | **`running` orphan.** Crash after `markEventRunning` but before a terminal mark leaves the row `running` forever. Drainer reads only `pending`; no reaper resets it. Cycle stalls, next stage never created. | Reaper: `claimed`>N min → `pending`. [design/workflow-orchestration] |
| DEL-2 | **[RESOLVED 2026-07-23]** outbox retry/backoff + dead-letter shipped. S1 | `shared/db/workflows.ts:200`; `handle-*.ts` | **`failed` is terminal.** No retry, no `attempts`, no dead-letter, no alert. Any transient error (Zalo 5xx, rate-limit `-32`, token blip, DB blip during `markEventDone`) permanently drops the stage **and all downstream stages**. | `attempts`+`next_attempt_at`+backoff; alert on stuck `failed`. [design/delivery-and-outbox] |
| DEL-3 | S1 | `handle-prescription-delivery.ts:63-67` vs create at `:168` | **`skipped` dead-ends the cycle.** Notifications-off at stage 1 → event `skipped`, `return_reminder` never created. Re-enabling later does not resurrect it. | Create next event even on skip, or reschedule from source. |
| DEL-4 | **[RESOLVED 2026-07-23]** reconciler derives missing delivery events. S1 | `incremental-prescription-refresh.ts:136` vs `:166`/`:192` | **"Exists in DB" ≠ "delivery event created."** Crash between prescription upsert and `createWorkflowEvent` → rerun filters the code as already-seen → delivery event never created. Prescription lands, patient never notified. | Derive events from DB state (reconciler), not from scrape-time "new". [design/workflow-orchestration] |
| DEL-5 | **[RESOLVED 2026-07-23]** intent written to outbox before send. S2 | `shared/zalo/send.ts:133→136` | **Log-after-send false failure.** If the `zalo_messages` INSERT throws after a successful Zalo POST, the event is marked `failed` though the patient received it — and never retried (DEL-2). Failed/attempted sends leave **no** `zalo_messages` row at all (success-only logging). | Write intent before send (outbox); log attempt + outcome separately. |
| DEL-6 | S3 | `shared/db/workflows.ts:186,193,200,211`; `db/schema.sql:224` | **"Append-only event log" is a lie** — status is `UPDATE`d in place, so no per-attempt history; a `running→failed` overwrite loses prior state and all but the last error. | Append attempt rows, or a separate `event_attempts` audit table. |
| DEL-7 | S3 | `services/scheduler/lock.ts`; `workflows.ts:137,186`; `send.ts:130` | **Single-instance assumption is load-bearing.** In-memory lock only; `SELECT` without `FOR UPDATE SKIP LOCKED`; `markEventRunning` is an unconditional UPDATE not a CAS on `pending`; `tracking_id: clinic_${Date.now()}` so Zalo won't dedup. A 2nd instance double-sends + overlaps crawls. | Atomic claim (`UPDATE…WHERE status='pending'…RETURNING`); stable idempotency key; document constraint. |

## OBSERVABILITY (`OBS`)

| ID | Sev | Where | Failure mode | Fix pointer |
|---|---|---|---|---|
| OBS-1 | S2 | `shared/db/notifications.ts:25` | **Monitoring fails green.** `catch { return false }` — a DB outage is indistinguishable from "operator muted notifications." Every workflow marks `skipped`; board shows nothing wrong. | Return `{value, degraded}`; treat degraded as `down`. [design/observability] |
| OBS-2 | S2 | `healthcheck/probes.ts:201-206` | **Health renders green while its data source is down.** Each collector degrades to a healthy default (`{failed:0}`, `latestRunFailed:false`) on query failure. | Probe failure ⇒ `down`, never a healthy default. |
| OBS-3 | S2 | `shared/logger.ts:19,25,57` | **Logs are unstructured text** to an ephemeral-container file. No JSON, no level filter, no correlation id. Unqueryable; gone on redeploy; no shipping. | Structured JSON + correlationId + off-box shipping. [design/observability] |
| OBS-4 | S2 | `backend/package.json` (absent) | **No metrics, no traces.** No `prom-client`/OTel/StatsD. Fail-rate recomputed on demand from rows (`probes.ts:119`). Trends/latency unanswerable. | Counter/histogram set; expose the event table as a metrics source. |
| OBS-5 | S3 | `shared/logger.ts:51` | **Observability layer's own silent-failure:** DB log sink is `.catch(()=>{})`. | Count drops; surface a degraded flag. |
| OBS-6 | S3 | `index-api.ts:668`; `healthcheck/run.ts:44`; `report.ts:177` | **Alerting is a once-daily poll on a 24h aggregate.** A 10:00 send failure waits until 07:00 next day unless it tips ≥50% fail-rate. | Event-driven alert on the failure event. |
| OBS-7 | S2 | `shared/zalo/auth.ts:225`; `index-scheduler.ts:30` | **Corrupt token file == no token file** — both `null`; `/health/zalo-token` reports "No token file" for a parse error. | Distinguish read-error from absent. |

## ERROR MODEL (`ERR`)

| ID | Sev | Where | Failure mode | Fix pointer |
|---|---|---|---|---|
| ERR-1 | S2 | `services/crawler/index.ts:53,70,83,93,106,119,132,145` | **8 discarded `runService` results.** Every CLI action (`migrate:*`, `refresh:*`, integrity, medicines) **exits 0 on failure and prints nothing.** Largest operator blind spot. | Check `result.ok`; `process.exit(1)` on failure. |
| ERR-2 | S2 | all 4 entrypoints (`index*.ts`) | **No `unhandledRejection`/`uncaughtException` handlers** (grep: zero). Fire-and-forget rejections bypass the app logger; modern Node may terminate silently. | Add process-level handlers routing to logger. [design/observability] |
| ERR-3 | **[RESOLVED 2026-07-23]** pg SQLSTATE `.code` preserved on wrapper (`db/client.ts:51`). S3 | `db/client.ts:47` | **`pg` error codes discarded.** Re-wrapped as plain `Error` → `23505`/`23503`/`40P01`/`57014` all become opaque strings; no caller can tell retryable from permanent. | Preserve `.code`/`.constraint` on the wrapper. [design/data-and-contracts] |
| ERR-4 | **[RESOLVED 2026-07-23]** worker persists structured `last_error` {code,category,retryable}. S2 | `handle-*.ts` (`:137`,`:112`,`:93`) | **`ZaloApiError` flattened to `.message`** into `markEventFailed`; `category`/`code`/`isRetryable` erased. Transient == permanent. Blocks smart retry (DEL-2). | Persist structured error; keep `retryable`. |
| ERR-5 | S3 | `handle-prescription-delivery.ts:127` | Two causes (no phone vs unregistered template) collapsed into one opaque string. | Distinct typed error kinds. |
| ERR-6 | S3 | codebase-wide | **No domain error taxonomy, no `Result<T,E>`.** Failure signalled by `throw` OR `null`/`[]`/`false`, mixed — how "empty" and "failed" get conflated. | `AppError` taxonomy modeled on `shared/zalo/errors.ts`. [design/data-and-contracts] |
| ERR-7 | S2 | `services/zalo/webhook.ts:35,65` | Webhook `handleEvent().catch(()=>{})` + discarded `runService`; already replied `200`, so Zalo never retries → total loss of a failed inbound command. | Check result; return non-200 on unrecoverable to let Zalo retry. [design/inbound-webhook] |
| ERR-8 | S3 | `scheduler.ts:149-362` | **9 un-`catch`ed `void insertSchedulerRun`.** The audit row liveness/health trust can vanish as an unhandled rejection → a run that happened looks like it never did. | `.catch(log)` each; alert on run-log write failure. |

## DATA CONTRACTS (`DATA`)

| ID | Sev | Where | Failure mode | Fix pointer |
|---|---|---|---|---|
| DATA-1 | S3 | `schema.ts:220,221,228,258,561` | **Every ID is a bare `string`.** `patient_code`/`prescription_code`/`phone`/`client_id`/`zalo_user_id` compile-time interchangeable; `BN…`/`DT…` contract lives only in comments. | Branded types + smart constructors. [design/data-and-contracts] |
| DATA-2 | S2 | `prescriptions.ts:174`, `medicines.ts:99`, `activities.ts:85` (`any[]`) | **Crawler DOM `as`-asserted onto `Crawler*` structs, no field validation.** Vietmis HTML change → type and object diverge with zero runtime signal. | `parse*(unknown)` per struct, modeled on `parseEventPayload`. [design/ingestion-crawler] |
| DATA-3 | S2 | `verify-token.ts:54`; `webhook.ts:44,47` | **Zalo responses cast wholesale.** `JSON.parse … as ZaloGraphProfile` (only `.error` checked); `id`/`name` flow into `miniapp_appointments.zalo_user_id`. | Parse + guard before use. [design/public-api], [design/inbound-webhook] |
| DATA-4 | S3 | `noco-client.ts:29`; `intercept.ts:35`; `index-api.ts:119` | NocoDB/XHR/Redis blobs cast to generic `T` / typed shape, unvalidated. | Parse at each boundary. |
| DATA-5 | S3 | `shared/db/scheduler-log.ts:48` | `row.job_name as JobName` — free-text column asserted into an 11-value union; any stray value becomes "valid." | Membership-check against the known set. |
| DATA-6 | S2 | `crawler/medicines.ts:32` | **`parsePrice` silent misparse.** Dot-grouped `"1.234.567"` → `parseFloat` = `1.234`. Money off by 10^6, no sanity bound. | Locale-aware parse + bound + reject-on-fail. [design/ingestion-crawler] |
| DATA-7 | S4 | `parse-utils.ts:31` | `parseViDate` accepts day 1–31 with no month bound; `31/02` rolls over instead of rejecting. | Month-specific day validation. |
| DATA-8 | S4 | `upsert-patients.ts:42` | `COALESCE(NULLIF(x,''),existing)` silently drops intentional blanking (can't clear a field via re-scrape). | Explicit "clear" sentinel if needed. |
| DATA-9 | S4 | `no validation lib` | No zod/joi/ajv anywhere; every boundary hand-rolled → uneven coverage (strong API-in, absent crawler/Zalo/Noco). | Adopt one schema lib for external boundaries. [design/data-and-contracts] |
| DATA-10 | S3 | `docs/architecture/overview.md` (the old `architecture.md:82-88` was deleted/superseded); `probes.ts:23`; Makefile `prod-cache-bust` vs `index-api.ts:107` | **Docs/types/tooling drift.** the retired `architecture.md` listed cron jobs + DB toggles that no longer exist; schema comment says `appointment_reminder` while code emits `return_reminder`; `make prod-cache-bust` deletes `clinic:config:v1` but the code caches under `clinic:config:v2` — the cache-bust target is a **no-op**. | Single-source + a doc/code drift check in CI. |

## CRAWLER RELIABILITY (`CRAWL`)

| ID | Sev | Where | Failure mode | Fix pointer |
|---|---|---|---|---|
| CRAWL-1 | S2 | `incremental-prescription-refresh.ts:109,117-120` | **Run-setup calls sit outside the per-item try** — a transient nav blip in `checkActivityChanged`/`getPageCount` aborts the whole run; recovery waits for the next 5-min tick. No backoff anywhere. | Wrap setup in bounded retry+backoff. [design/ingestion-crawler] |
| CRAWL-2 | S3 | `activities.ts:77`; `page-helpers.ts:60,84,…` | **Unbounded `page.evaluate` / `locator.count()`**, incl. the in-browser `g.fetch("/ajaxh.axd")` — first call of every run, no timeout. Hang caught only by the 10-min job guard → possibly the 45-min autoheal. | Per-call timeouts via `withTimeout`. |
| CRAWL-3 | S3 | `client.ts:94` | Zalo auth retries once, no backoff; rate-limit `-32` not retried. | Bounded exponential backoff on retryable categories. [design/delivery-and-outbox] |
| CRAWL-4 | S4 | `liveness.ts:54` | Boot crash-loop that never writes a first run-log row is invisible to wedge detection (relies on Docker `start_period`). | Readiness gate on first successful run. [design/observability] |
| CRAWL-5 | S4 | `crawler-guard.ts:37`; `browser.ts` | If `closeBrowser` itself exceeds the 30s guard, the OS Chromium can leak until autoheal reclaims it (documented, accepted). | Accept; ensure autoheal covers it. |

## REQUEST-PATH FIRE-AND-FORGET (`REQ`)

| ID | Sev | Where | Failure mode | Fix pointer |
|---|---|---|---|---|
| REQ-1 | **[RESOLVED 2026-07-23]** booking-confirm + admin-notify enqueued in the booking txn (`index-api.ts:639`). S1 | `index-api.ts:620,634` | Booking **confirmation** + **admin notify** fired `void…catch(log)` after `201`; can fail with only a log line. Client told "success." Same class as the documented mini-app partial-success mask (`troubleshooting.md:87`). | Transactional outbox. [design/delivery-and-outbox] |
| REQ-2 | S3 | `index-api.ts:240,497` | Contact/phone persistence fire-and-forget; a dropped write silently loses the cache row. | Outbox or await-with-record. |

---

## Fix sequencing

See [`system-design-review.md` §8](system-design-review.md) for the P0/P1/P2 roadmap and
[`../design/readme.md`](../design/readme.md) for the target systems that structurally remove
these classes of defect. Quick map:

- **P0 (week):** ERR-1, ERR-2, ERR-3, OBS-1, OBS-2, DEL-1, DEL-2 (minimal).
- **P1 (month):** ERR-4/6, DATA-1/2/3, OBS-3, DEL-4, DATA-6.
- **P2:** DEL-5, REQ-1 (outbox), OBS-4/6, OBS-3 shipping.
