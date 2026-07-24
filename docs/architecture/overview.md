---
name: architecture-overview
description: Current-state architecture — containers, the real cron jobs, watchdog layers, typed data-flow diagrams, and the load-bearing invariants. Replaces the retired docs/dev/architecture.md.
---

# Architecture Overview (current state)

> Status: CURRENT — verified 2026-07-21 against `scheduler.ts`, `index-scheduler.ts`,
> `index-api.ts`, `db/schema.sql`, `shared/schema.ts`, and `docker-compose.prod.yml`.
> This replaces the retired `docs/dev/architecture.md` (whose cron table and workflow
> model were fiction — audit DATA-10). Target-state design lives in `docs/design/` and
> is **never** current state. Infra/deploy detail: [../operations/deploy.md](../operations/deploy.md).

One codebase (`backend/`), three entrypoints, one scheduler instance, everything on a
single host behind a Cloudflare Tunnel.

---

## Containers

Backend (built from `backend/Dockerfile`, one target each):

| Container | Entrypoint | DB user | Port | Role |
|---|---|---|---|---|
| `clinic_backend_api` | `src/index-api.ts` | `clinic_api` (SELECT all; INSERT/UPDATE on `miniapp_appointments`, `zalo_contacts`; INSERT `zalo_messages`) | 3002 (prodnet only; public via Traefik `/miniapp`) | Public miniapp API + the daily health report ([../services/backend-api.md](../services/backend-api.md), [../services/healthcheck.md](../services/healthcheck.md)) |
| `clinic_backend_scheduler` | `src/index-scheduler.ts` | `clinic_user` (owner) | 3001 (prodnet only, no public route) | All cron jobs, Playwright crawler, **sole Zalo token writer** ([../services/scheduler.md](../services/scheduler.md)) |
| `clinic_backend_zalo` | `src/index-zalo.ts` | `clinic_user` | 3000 | Inbound OA webhook — **built but disabled** (`profiles: [disabled]`) |

`src/index.ts` is the legacy combined dev entrypoint (`npm run dev`) — never deployed.

Infra: Postgres 16 (`clinic` + `noco` DBs), Redis 7 (api's 5-min config cache), NocoDB
(nurse UI), MinIO (patient images/files), Traefik, cloudflared, `clinic_backup`
(nightly pg_dump → local + R2), `willfarrell/autoheal` (restarts the scheduler on
unhealthy). Routes and boot procedures: [../operations/deploy.md](../operations/deploy.md).

## The real cron jobs (verified against `scheduler.ts`)

All schedules are code constants — **redeploy to change**; there are no DB toggles.
Every run is recorded in `scheduler_run_log` (`insertSchedulerRun`), success or failure.

| Job | Cadence | What it actually does |
|---|---|---|
| `cron-daily-maintenance` | 02:00 VN (`0 19 * * *` UTC) | `runDailyMaintenance` — 6-phase nightly sweep: patient-list freshness scan + client sync, DB-driven repair (broken links, stale dates, missing uploads), today+yesterday prescription resync, full vietmis-vs-DB gap detection (`runIntegrityCheck`), client exam-date reconciliation, orphaned-pending-event cleanup. Owns one browser session for the whole sweep (~17 min observed) |
| `cron-medicines-sync` | 04:00 VN (`0 21 * * *` UTC) | `syncMedicinesFromList` — full medicines-catalog scrape (~1.3 min observed) |
| `cron-incremental-prescription-refresh` | every 5 min (`setInterval`, not node-cron) | Drain leftover `prescription_delivery` events; check the vietmis activity feed — no change ⇒ skip; else scan the prescription list (≤ 10 pages, ≤ 50 patients), sync new patients + prescriptions, create `prescription_delivery` events and **fire them immediately** (~35 s observed) |
| `cron-reminder-check` | every 5 min (`*/5 * * * *`) | `runPendingReturnReminders` — enqueue due `return_reminder` events to the outbox (+ legacy `appointment_reminder` rows) |
| `cron-post-exam-check` | every 5 min (`*/5 * * * *`) | `runPendingPostCheckups` — enqueue due `post_checkup` events to the outbox |
| `cron-zalo-token-refresh` | every 4 h (`0 */4 * * *`) + once at boot | `refreshTokens` — rotate the 25 h access token (~6 retry slots before expiry) |
| `cron-reconciler` | every 30 min | Re-derive missing `prescription_delivery` events from DB state so a crash between DB write and enqueue can't drop a message; watermark (`reconcile_watermark`) seeded to deploy time |
| `cron-tags-rebuild` | daily 03:00 VN (`0 20 * * *` UTC) | Rebuild `clients.tags` from `patient_workflow_events` (derived cache, not source of truth) |
| `cron-outbox-worker` | ~15 s interval (`setInterval`) | Drain `outbox_messages` via `FOR UPDATE SKIP LOCKED` claim; send with retry/backoff; dead-letter after `OUTBOX_MAX_ATTEMPTS` (with an alert). `notifications_enabled` is checked here at drain time |
| `cron-outbox-reaper` | ~1 min interval (`setInterval`) | Reclaim outbox rows stuck `in-flight` (worker crashed mid-send) back to `pending` for redelivery |

Plus, **in the api container**: the health report/alert cron runs every ~15 min
(`HEALTHCHECK_CRON`, `*/15 * * * *`), gated by `HEALTHCHECK_ENABLED`. The separate
daily business digest runs at `0 0 * * *` UTC = 07:00 VN.

The `JobName` union in `shared/schema.ts` still lists retired names
(`cron-sync-patients`, `cron-admin-digest`, `crawler-*`) and now also includes the four
new names (`cron-reconciler`, `cron-tags-rebuild`, `cron-outbox-worker`,
`cron-outbox-reaper`) — the ten jobs above are registered.

## Watchdog layers (what restarts/recovers what)

Layered from inner to outer — each catches what the previous one can't:

1. **Per-job wall-clock guard** (`runCrawlerGuarded`, `scheduler.ts:55-76` +
   `crawler-guard.ts`): every crawler job body runs under a timeout (incremental
   10 min, medicines 30 min, daily 5 h), then a bounded (30 s) forced `closeBrowser`.
   Guarantees the job promise settles so the lock's `.finally(releaseJob)` runs — the
   fix for the hang that pinned the lock for **33 days**.
2. **In-memory locks** (`lock.ts`): per-job locks plus one exclusive crawler lock —
   heavy and light crawls never overlap; a still-running job's next tick is skipped.
3. **Startup stale-job recovery** (`checkAndRecoverOnStartup`, `scheduler.ts:121-216`):
   on boot, jobs whose last **successful** run is older than `STALE_THRESHOLDS`
   (incremental 30 min · daily 25 h · token refresh 5 h) fire immediately — catch-up
   after downtime, no manual step.
4. **Liveness → Docker healthcheck → autoheal** (`/health/liveness`,
   `index-scheduler.ts:52-75` + `liveness.ts`): 503 when the incremental refresh has
   written **no run-log row at all** in 45 min (true wedge — a completed-but-failed run
   writes a row and is deliberately *not* a wedge, so a failing crawler can't
   restart-loop), or during the 00:00-VN hygiene window (self-throttled to once/night
   via a 12 h min-uptime gate). Docker marks unhealthy after 3×60 s; autoheal (30 s
   poll, 300 s start grace) restarts the container.
5. **Outside observer** (`services/healthcheck/` in the **api** container): probes every
   container + crawler freshness + Zalo state daily at 07:00 VN; emails on `down`
   (only if `HEALTHCHECK_ENABLED=true` — default false, must-fix G1) and pings a
   Healthchecks.io dead-man's-switch. Alert semantics: [../operations/runbook.md](../operations/runbook.md).

Known blind spot: a **zero-row successful crawl is GREEN** through all five layers
(selector drift ⇒ silence, not failure) — must-fix G4/R2.

## Data flow 1 — vietmis → patient notification

Named types at each hop are from `backend/src/shared/schema.ts` unless noted.

```mermaid
flowchart TD
    V[vietmis.vn HTML/XHR] -->|"HTTP ingestion (services/vietmis-http — wired as path of record<br/>for incremental refresh); Playwright lazy-only for image/file downloads"| C
    C["services/crawler (single.ts — the only bridge)<br/>CrawlerPatientProfile · CrawlerPrescriptionListRow ·<br/>CrawlerPrescriptionDetail · CrawlerMedicineItem"]
    C -->|"VietmisPatientInsert · VietmisPrescriptionInsert ·<br/>VietmisPrescriptionMedicineInsert"| D["services/db-sync"]
    D --> PG[("Postgres: vietmis_patients ·<br/>vietmis_prescriptions · vietmis_prescription_medicines")]
    D -->|images/files| M[("MinIO ./minio-data")]
    S["scheduler: incremental-prescription-refresh<br/>(new DT detected)"] -->|"PatientWorkflowEventInsert<br/>UNIQUE(workflow_id, prescription_code, event_type)"| E[("patient_workflow_events<br/>pending → running → done | failed | skipped")]
    PG --> S
    E -->|"WorkflowEventWithPatient<br/>(shared/db/workflows.ts)"| W["services/workflows handlers<br/>prescription_delivery → return_reminder (exam−1d)<br/>→ post_checkup (exam+3d)"]
    W -->|"enqueueOutbox(...) IN the same DB txn — never sends inline"| OB[("outbox_messages<br/>pending → in-flight → sent | dead")]
    OB -->|"cron-outbox-worker drains via SKIP LOCKED;<br/>notifications_enabled gate; sendTemplate (ZBS, paid)<br/>retry/backoff, dead-letter after OUTBOX_MAX_ATTEMPTS"| Z["Zalo ZBS API<br/>business.openapi.zalo.me"]
    Z -->|"message_id"| ZM[("zalo_messages — ZaloMessageInsert,<br/>direction='out', written by shared/zalo/send.ts")]
```

Notes: the workflow event row is the state machine (`patient_workflows` is just the
per-patient parent; `clients.tags` at best a derived cache). Handlers enqueue the send to
`outbox_messages` in the same DB transaction and never send inline; the delivery worker
(`services/delivery/worker.ts`, `cron-outbox-worker`) drains the outbox, sends with
retry/backoff, and dead-letters after `OUTBOX_MAX_ATTEMPTS` (with an alert). `failed` is
**no longer terminal** — the worker retries and `cron-reconciler` re-derives dropped
`prescription_delivery` events. Errors surface as `ZaloApiError`.

## Data flow 2 — miniapp booking

```mermaid
flowchart TD
    MA["Zalo mini app (miniapp/)"] -->|HTTPS| CF["Cloudflare edge → Tunnel (cloudflared)"]
    MA -.->|"parallel dual-write (PII surface — M4)"| GS[("Google Sheet")]
    CF --> T["Traefik :80 — Host nocodb.DOMAIN + PathPrefix /miniapp (stripped)"]
    T --> API["index-api.ts (backend-api, clinic_api DB user)"]
    API -->|"GET /api/v1/clinic*<br/>ClinicPublicData · WorkingHours · ClinicHoursOverride"| R[("Redis clinic:config:v2, TTL 300 s")]
    R -->|"miss/down → read pool (5 conn)"| PG[("Postgres clinic_config")]
    API -->|"POST /api/v1/appointments<br/>MiniAppAppointmentRequest → softZaloIdentify<br/>(never 401 — unverified:/anon: ids) → validate"| INS["MiniAppAppointmentInsert<br/>write pool (3 conn), VN-day upsert +<br/>confirmation_id CTE"]
    INS --> APPT[("miniapp_appointments")]
    API -->|"same-txn enqueue, 201 after COMMIT"| FF["outbox_messages rows:<br/>scheduleConfirm (ZBS) + admin_notify"]
    FF --> W["services/delivery/worker.ts (drains outbox, retry/backoff/dead-letter)"]
    FF --> Z["Zalo APIs"]
```

Notes: `/appointments` soft-auth and the Sheet dual-write's partial-success masking are
deliberate, documented trade-offs — [../operations/troubleshooting.md](../operations/troubleshooting.md).
Confirmation + admin-notify are **enqueued to `outbox_messages` in the same transaction** as
the appointment row; the `201` returns only after COMMIT and the delivery worker sends with
retry/backoff/dead-letter — no post-201 fire-and-forget send that a crash can lose (F2; the
earlier audit REQ-1 reliability gap is closed).

## Invariants (load-bearing — do not "fix" casually)

- **Single Zalo token writer.** `ZALO_CAN_REFRESH_TOKENS=true` **only** in
  `backend-scheduler`. The refresh_token is single-use on Zalo's side; a second writer
  (or two scheduler instances) burns it permanently → manual re-auth by the one person
  who can.
- **Scheduler replicas = 1.** All job/crawler mutual exclusion is **in-memory**
  (`lock.ts`); event claiming is not `FOR UPDATE SKIP LOCKED` (audit DEL-7). A second
  scheduler instance double-sends patient messages and overlaps crawls.
- **Workflow dedup is the DB constraint** `UNIQUE (workflow_id, prescription_code,
  event_type)` (`schema.sql:239`) + `ON CONFLICT DO NOTHING` on event insert — one
  message per stage per prescription cycle, enforced even across crashes/re-scans.
- **`notifications_enabled` is the only send gate** — one `settings` row, checked
  inside each handler at send time; off ⇒ event `skipped`, cycle recorded, nothing
  sent. The scheduler and crawler never check it; crawls always run.
- **Crawler exclusivity:** one crawler job at a time (shared browser singleton);
  crawler jobs must run under `runCrawlerGuarded`.
- **`db:init` is additive-only** — safe on a populated DB but cannot evolve existing
  tables ([../operations/deploy.md](../operations/deploy.md) § Schema changes).
- **Service boundaries** (convention, not compiler-enforced): `vietmis-crawler/` pure
  Playwright, no DB; `db-sync/` pure DB, no Playwright; `services/crawler/` the only
  bridge; `shared/zalo/` imports no services; `workflows/` never imports `scheduler/`
  or `services/zalo/`; `index-api.ts` never imports `scheduler/` or `workflows/`
  (it observes the scheduler over HTTP only).
