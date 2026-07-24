---
name: conventions
description: Cross-cutting operational conventions — timezone handling (UTC containers, VN-derived crons), DB timestamp policy, log-level semantics, and ID/code naming.
---

# Operational Conventions

> Status: CURRENT — verified 2026-07-21 against `scheduler.ts`, `index-scheduler.ts`,
> `index-api.ts`, `db/schema.sql`, `shared/logger.ts`, and `infra/backup/Dockerfile`.
> Closes must-fix M5 (timezone convention was previously re-derived by hand at every
> cron comment).

---

## Timezones

**Backend containers run UTC.** Vietnam is **UTC+7, no DST** — the offset is constant,
so every VN↔UTC conversion is a fixed `−7h`:

`VN time − 7 h = UTC cron expression`.

| Where | Expression (UTC) | VN meaning | Source |
|---|---|---|---|
| `cron-daily-maintenance` | `0 19 * * *` | 02:00 VN | `scheduler.ts:85` |
| `cron-medicines-sync` | `0 21 * * *` | 04:00 VN | `scheduler.ts:86` |
| `cron-reminder-check` / `cron-post-exam-check` | `*/5 * * * *` | every 5 min (TZ-free) | `scheduler.ts:87-88` |
| `cron-zalo-token-refresh` | `0 */4 * * *` | every 4 h (TZ-free) | `scheduler.ts:89` |
| incremental prescription refresh | `setInterval` 5 min (not cron) | every 5 min | `scheduler.ts:90` |
| `cron-tags-rebuild` | `0 20 * * *` | 03:00 VN | `scheduler.ts:91` |
| `cron-reconciler` | every 30 min (TZ-free) | every 30 min | `scheduler.ts:92` |
| health report / alert cron (in `backend-api`) | `*/15 * * * *` | every 15 min (TZ-free) | `index-api.ts:685` |
| business digest (in `backend-api`) | `0 0 * * *` | 07:00 VN | `index-api.ts:701` |
| scheduler hygiene-restart window | `vnHour === 0` computed as `UTC now + 7h` | 00:00–00:59 VN | `index-scheduler.ts:70` |

**The one exception:** the `clinic_backup` container sets `TZ=Asia/Ho_Chi_Minh` in its
Dockerfile, so its crontab entry `0 23 * * *` is **23:00 VN local**, not UTC. Don't
"fix" that entry to UTC arithmetic.

Rules:
- When adding a cron, write the constant in UTC and put the VN meaning in the adjacent
  comment (the file already follows this: "All times below are UTC. VN = UTC+7").
- When code needs "current VN hour", follow the existing pattern
  `new Date(Date.now() + 7 * 3_600_000).getUTCHours()` or SQL
  `AT TIME ZONE 'Asia/Ho_Chi_Minh'` — never `getHours()` on a server Date.

## DB timestamp policy

- **Every date-time column in `schema.sql` is `TIMESTAMPTZ`** (stored UTC, sent with
  offset). There are no `date`/`time`-typed columns in the current schema.
- `miniapp_appointments.scheduled_at` is a `TIMESTAMPTZ` carrying the **combined
  appointment date + time as submitted in VN local (+07:00)** (`schema.sql:315`). VN-day
  bucketing (the per-day rebooking upsert, `confirmation_id` sequence, daily caps) is
  done in SQL via `(scheduled_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date` — copy that
  pattern for any "per VN calendar day" logic.
  > Older docs (and must-fix M5) refer to `appointment_date date` + `appointment_time time`
  > columns — those **do not exist** in the current schema; they were replaced by
  > `scheduled_at`.
- Vietmis-sourced dates keep **both** forms: the raw scraped string in a `*_raw TEXT`
  column (VN-format `DD/MM/YYYY[ HH:MM]`, e.g. `created_date_raw`,
  `next_exam_date_raw`) and the parsed `TIMESTAMPTZ` sibling (`created_at`,
  `next_exam_date_at`). The raw column is the audit trail; the `_at` column is what
  logic uses. Never parse `_raw` ad hoc in a new call site — if the `_at` column is
  null, the value was unparseable.

## Log levels (`shared/logger.ts` — `info` / `warn` / `error`)

| Level | Semantics | Examples in code |
|---|---|---|
| `error` | **An operator should look.** Something failed that won't heal itself or costs data/messages | boot token-refresh failure (`index-scheduler.ts:110` — deliberately "Error — not warn"), event handler failures, DB pool errors |
| `warn` | **Degraded but running.** The system compensated; worth seeing in aggregate, not individually actionable | Redis down → serving from Postgres, notifications flag unreadable → defaulting off, headless override, empty template params refused |
| `info` | **Lifecycle.** Normal starts/completions/decisions | `runService` started/completed, job summaries, "No activity change detected" |

There is no `debug` level, no rotation, and no severity filtering anywhere (plain text
to console + `backend/logs/app.log`; `setDbLogger` exists but is unwired) — must-fix G6;
structured JSON + rotation is roadmap Phase D. Until then: keep the semantics above
honest, because `grep -c ERROR app.log` is the only filter an operator has.

## ID / code conventions

| Identifier | Shape | Rules |
|---|---|---|
| Patient code | `BN…` (e.g. `BN260225002`) | Issued by vietmis; unique key of `vietmis_patients` and business join key everywhere. Never fabricate one |
| Prescription code | `DT…` (e.g. `DT260225004`) | Issued by vietmis; unique key of `vietmis_prescriptions`; groups a workflow cycle |
| **Test seeds** | `BN99…` / `DT99…` | Integration tests (`clinic_test` DB) use the 99-prefix so they can never collide with real vietmis codes |
| Internal row ids | UUIDv7, app-generated | `clients.id`, `patient_workflows.id`, `patient_workflow_events.id`, `miniapp_appointments.id` — generated with `uuid` v7 in app code, never by the DB |
| Zalo user id | opaque string | OA-scoped `getUserInfo().id`; **soft-auth synthetics** in `miniapp_appointments.zalo_user_id`: `unverified:<sha256(token)/32>` (stable per session) and `anon:<uuidv7>` (per request) are expected values, not corruption ([troubleshooting.md](troubleshooting.md)) |
| Job names | `cron-*` literals | The `JobName` union in `shared/schema.ts:550-561` — note it still carries retired names (`cron-sync-patients`, `cron-admin-digest`); the 10 jobs in [architecture/overview.md](../architecture/overview.md) (including `cron-reconciler`, `cron-tags-rebuild`, and the `cron-outbox-worker` / `cron-outbox-reaper` interval workers) are registered today |
| Event types | plain TEXT | `prescription_delivery` / `return_reminder` / `post_checkup`. Legacy `appointment_reminder` rows exist and are still drained (`run-workflow.ts:99-103`); schema comments naming `appointment_reminder` are the stale spelling (audit DATA-10) |

All IDs are plain `string` at the type level — nothing stops a `BN` code being passed
where a `DT` code is expected (audit DATA-1). Until branded types land, keep variable
names explicit (`patientCode`, `prescriptionCode`).
