# Resilience Upgrade Roadmap — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **This is a MASTER ROADMAP.** Phases 0, A, B, C are fully specified and executable now. Phases D–G each end by producing their own detailed plan file (same directory) once Phase B's audit output exists — do not improvise their code from this document alone.

**Goal:** Make the clinic backend operationally resilient: truthful docs, verified code status, immediate alerting on critical failures, filterable structured logs, recoverable patient-event state — without adding heavy infrastructure.

**Architecture:** Keep the single-VM, few-components philosophy. Reuse what is already built (healthcheck module, `scheduler_run_log`, `patient_workflow_events`, watchdog/liveness layers). Add: a fast alert-evaluation loop with persisted state, JSON structured logging with rotation, SQL-view-based business metrics folded into the existing email digest, and the outbox/reconciler from `docs/design/` — corrected for the flaws found in review (backfill watermark, single retry stack, outbox reaper).

**Tech Stack:** TypeScript strict, Node 20, Postgres, Redis, nodemailer (exists), vitest projects. **Explicitly excluded:** Prometheus, Grafana, Loki, Kafka, any new always-on container.

## Global Constraints

- All env access via `backend/src/shared/config.ts` — never `process.env` elsewhere.
- Shared types in `backend/src/shared/schema.ts`; DDL in `backend/src/db/schema.sql` applied via `npm run db:init`.
- No `any` without comment; no `as X` on external data; explicit return types on exports.
- Before every commit: `cd backend && npx tsc --noEmit && npm test`.
- Scheduler stays single-instance (replicas = 1); `ZALO_CAN_REFRESH_TOKENS=true` only in scheduler.
- New cron cadences are code constants in `scheduler.ts` (no DB toggles), redeploy to change.
- Outbound patient messages stay gated by the single `notifications_enabled` settings row.
- Docs precedence once Phase A lands: `docs/operations/*` wins on infra facts; `docs/design/*` is target-state only.

## Current baseline (verified 2026-07-21 — read before any phase)

| Capability | Status | Evidence |
|---|---|---|
| Health module | **Built** | `backend/src/services/healthcheck/` (run, probes, report, render, notify) |
| Operator email + dead-man's-switch | **Built but throttled** | `notify.ts`; daily 07:00 only, `down`-severity only, `HEALTHCHECK_ENABLED` defaults **false** (`docker-compose.prod.yml:312`) |
| Watchdog/staleness | **Built** | `getStaleJobs` (`shared/db/scheduler-log.ts:101`), liveness+autoheal (`index-scheduler.ts:52-75`), crawler-freshness 45 min (`report.ts:121-138`) |
| Structured logging | **Absent** | `shared/logger.ts` = plain text, no rotation, `setDbLogger` never wired |
| Outbox / delivery queue | **Design-only** | `docs/design/delivery-and-outbox.md`; zero code matches `outbox` |
| vietmis pure-HTTP client | **Built, NOT wired** | `services/vietmis-http/` parity-verified; all 6 crons still Playwright |
| Business metrics | **Absent** | `report:*` = manual CLI dumps only |
| Zalo retry/backoff | **Thin** | one auth-retry only (`shared/zalo/client.ts:92-100`); no backoff loop |

---

### Task 0.1: Settle "who is prod" and fix the truth chain

`docs/dev/production-deploy.md` + `docs/dev/migration-do.md` (dated 2026-07-21) say prod = **clinic-0, manual deploy**. `CLAUDE.md` + `docs/design/platform-and-deploy.md` say **GCP, auto-pull** — and platform doc claims "RPI5 mentions are stale", now inverted.

**Files:**
- Modify: `CLAUDE.md` (Server access & deploy model section)
- Modify: `docs/design/platform-and-deploy.md:23-25`
- Modify: `docs/dev/troubleshooting.md` (precedence note)

**Steps:**
- [ ] **Step 1:** Confirm with operator which host is live prod today (clinic-0 per newest docs — verify, do not assume; check `~/.ssh/config` aliases and ask user if ambiguous).
- [ ] **Step 2:** Update `CLAUDE.md` server-access section to the confirmed host + deploy mode; delete the now-false "RPI is stale" claims wherever they appear (`grep -ri "rpi" docs/ CLAUDE.md`).
- [ ] **Step 3:** Add one precedence line to `CLAUDE.md` and `docs/README.md` (created in A.1): "On infra facts, `docs/operations/` wins; on failure behavior, `troubleshooting.md` wins; `docs/design/` is target-state, never current-state."
- [ ] **Step 4:** Commit: `docs: reconcile prod host identity, add doc precedence rule`

---

## Phase A — Docs cleanup + unified layout (1–2 days, docs only)

### Task A.1: Create the new docs tree + index

Target layout (create dirs, move files with `git mv`, no content rewrites yet):

```
docs/
  README.md            ← NEW index: every doc listed with status badge
  operations/          ← CURRENT truth, operator-facing
    deploy.md          ← from dev/production-deploy.md
    runbook.md         ← NEW (Task A.4)
    verification.md    ← NEW (Task A.4)
    backup-restore.md  ← extracted from migration-do.md restore sections
    config-surface.md  ← NEW (Task A.5)
    conventions.md     ← NEW (Task A.5: timezone, log levels, naming)
  architecture/        ← CURRENT-state design
    overview.md        ← rewrite of dev/architecture.md (Task A.3)
    security.md        ← NEW (Phase G input; stub now with known facts)
  design/              ← unchanged 9 files = TARGET state (fix in Phase F prep)
  services/            ← per-service contracts, template-normalized (Task A.6)
  dev/                 ← standards.md, audit.md, migration-do.md (historical runbook)
  archive/             ← everything stale beyond repair
  clinic/  research/  agents/  superpowers/   ← unchanged
```

**Steps:**
- [ ] **Step 1:** `git mv` files per table above; leave redirect stubs (2 lines: "moved to X") at old paths that CLAUDE.md references, then update CLAUDE.md paths.
- [ ] **Step 2:** Write `docs/README.md`: table of every doc — columns: path, one-line purpose, status badge `CURRENT | TARGET-DESIGN | HISTORICAL | STALE`, last-verified date.
- [ ] **Step 3:** Stamp a status header line at the top of every file in `docs/operations`, `docs/architecture`, `docs/services`, `docs/design`: `> Status: CURRENT — verified 2026-07-21` (or TARGET-DESIGN etc.).
- [ ] **Step 4:** Commit: `docs: restructure into operations/architecture/design/services tree`

### Task A.2: Kill the fiction docs

Review found these actively lie:

| Doc | Lie | Action |
|---|---|---|
| `services/scheduler.md` | All 5 listed cron jobs + DB-toggle SQL are invented; real 6 jobs absent; omits liveness/lock/run-log | **Rewrite** (Task A.6 template) from `scheduler.ts` |
| `services/workflows.md` | File map 100% wrong; wrong table (`patient_workflows` vs `patient_workflow_events`); omits `notifications_enabled` | **Rewrite** from `services/workflows/` source |
| `dev/backend-overview.md` | Dead make targets, dead `.env` flow, "setDbLogger not implemented" (it is) | **Archive**; fold surviving truths into `docs/README.md` + operations/deploy.md |
| `dev/architecture.md` | 5 dead cron jobs w/ DB toggles (`:76-88`), `patient_workflows` as source of truth (`:94-96`) — flagged by audit DATA-10, never fixed | **Rewrite** as `architecture/overview.md` (Task A.3) |
| `services/zalo-library.md` | 20h token cron (actual 4h, `scheduler.ts:84`); file map missing `client.ts`/`errors.ts`/`admin-notify.ts` | **Patch** those sections only |
| `services/backend-api.md` | `pkapi.DOMAIN` residue (`:15`); claims `/appointments` hard-auth (soft-auth is deliberate, `troubleshooting.md`); omits `/health/report` + healthcheck cron | **Patch** |
| `services/crawler.md` | Integrity-cron that isn't registered (`:105`); dead `npm run migrate --` CLI (`:111-118`) | **Patch** + add "production consumer = 5-min incremental refresh; replacement path = vietmis-http" |
| `dev/standards.md` | Pre-vitest bootstrap + standalone test-runner era (`:50-52`) | **Patch** testing section: vitest projects, `tests/setup/setup-db.ts`, `clinic_test` |

**Steps:**
- [ ] **Step 1:** Patch-class docs first (zalo-library, backend-api, crawler, standards) — surgical edits, verify each claim against source before writing.
- [ ] **Step 2:** Archive `backend-overview.md` → `docs/archive/` with tombstone note.
- [ ] **Step 3:** Rewrites (scheduler.md, workflows.md) happen in Task A.6 under the template.
- [ ] **Step 4:** Commit per doc: `docs(<name>): remove fictional <thing>, sync to code`

### Task A.3: Current-state architecture + data-flow doc

**Files:** Create `docs/architecture/overview.md` (replaces `dev/architecture.md`).

Must contain (all verified against source, with file refs):
- [ ] Container table (api / scheduler / zalo-disabled) + entrypoints + DB users.
- [ ] The real 6 cron jobs + cadences from `scheduler.ts`, + the watchdog layers (startup recovery, liveness, autoheal).
- [ ] **Data-flow diagrams (mermaid), current state:** (1) vietmis → crawler/vietmis-http → db-sync → Postgres → workflows → zalo send → `zalo_messages`; (2) miniapp → Traefik `/miniapp` → index-api → Postgres/Redis → admin-notify. Each hop labeled with the named type that crosses it (`Crawler*` types, `shared/schema.ts` refs).
- [ ] Named current invariants in one place: single-writer refresh token; `UNIQUE(workflow_id, prescription_code, event_type)` dedup; `notifications_enabled` gate; scheduler replicas=1.
- [ ] Commit: `docs: current-state architecture with typed data-flow map`

### Task A.4: Operations runbook + verification doc (the missing "is prod OK?" docs)

**Files:** Create `docs/operations/runbook.md`, `docs/operations/verification.md`.

- [ ] **verification.md** — post-deploy smoke checklist, lifted from `migration-do.md` validation checklist + `make prod-healthcheck-now`, generalized for every ordinary deploy: container `docker ps` expectations, `/health`, `/health/report`, `/health/zalo-token`, one Redis GET, one Postgres count, one miniapp API curl, expected-healthy sample outputs pasted in.
- [ ] **runbook.md** — two tables: (1) *alert → action*: for each healthcheck alert dimension (zalo token, crawler freshness, notification silence, delivery fail-rate, container down) — what it means, first command to run, escalation; (2) *dependency down → what you'll observe*: Postgres, Redis (→ Postgres fallback per `backend-api.md:128`), vietmis (site down vs DOM drift vs login fail), Zalo API (-501 table already in troubleshooting.md — link, don't duplicate), Cloudflare tunnel. Source the defect-mode rows from `dev/audit.md` (OBS-1, DATA-2) but write them as operator-visible behavior.
- [ ] Commit: `docs(operations): add runbook and deploy verification checklist`

### Task A.5: Conventions + config-surface one-pagers

**Files:** Create `docs/operations/conventions.md`, `docs/operations/config-surface.md`.

- [ ] **conventions.md:** containers run UTC — VN cron expressions derived how; DB timestamp policy (`timestamptz` everywhere; the naked `appointment_date date`/`appointment_time time` columns are VN-local — state it); log level meanings (error = operator must look, warn = degraded-but-running, info = lifecycle).
- [ ] **config-surface.md:** every knob in three tables — env vars (from `shared/config.ts`, the single source), NocoDB-live-editable settings rows (`notifications_enabled`, work hours), code constants requiring redeploy (cron cadences, thresholds in `report.ts`). Fix on sight: `make prod-cache-bust` deletes `clinic:config:v1` while code caches `v2` — patch Makefile in same commit.
- [ ] Commit: `docs(operations): conventions + full config surface; fix cache-bust key`

### Task A.6: Service-doc template + rewrite the two fiction docs

**Files:** Create `docs/services/_template.md`; rewrite `docs/services/scheduler.md`, `docs/services/workflows.md`.

- [ ] **Step 1:** Write `_template.md` with mandatory sections — model on `vietmis-http.md`/`healthcheck.md` (the two docs review graded clean):

```markdown
# <service> — Status: CURRENT (verified YYYY-MM-DD)
## PURPOSE            — 2 sentences, what breaks if this dies
## MUST / MUST NOT    — invariants + forbidden imports/behaviors
## LOGIC              — numbered actual flow, file:line anchored
## DATA IN/OUT        — named types + where defined, per boundary
## RUN ALONE          — exact command, minimal env, works today
## HEALTHY RUN LOOKS LIKE — N log lines, run-log row, tables touched, duration range
## VALIDATE           — vitest project + command; how to check it in prod
```

- [ ] **Step 2:** Rewrite `scheduler.md` from `scheduler.ts` source: real 6 jobs table, `runService` → `insertSchedulerRun` chain, stale-job recovery, liveness/wedge/autoheal, crawler lock. This is the most operationally critical container — the doc must cover what caused the 33-day outage.
- [ ] **Step 3:** Rewrite `workflows.md` from source: real handler files, `patient_workflow_events` model, `notifications_enabled` gate semantics (off → `skipped`).
- [ ] **Step 4:** Add `HEALTHY RUN LOOKS LIKE` + `VALIDATE` sections to remaining service docs (backend-api, crawler, db-sync, zalo-webhook — webhook doc must state **disabled in prod**, `profiles: [disabled]`).
- [ ] **Step 5:** Commit: `docs(services): template + truthful scheduler/workflows rewrites`

---

## Phase B — Code audit + drift matrix (answers "unknown status, how many bugs")

The repo already has a defect register with IDs: `docs/dev/audit.md` (OBS-*, DEL-*, DATA-*, ERR-*, CRAWL-*). Design docs claim to "close" IDs; nobody has verified which are actually fixed in code vs merely designed-away.

### Task B.1: Verify the audit register against code

- [ ] **Step 1:** Dispatch review agents (or work through inline) — for every ID in `audit.md`: status `{fixed-in-code (commit ref) | open | superseded-by-design-only}` with file:line evidence. Groups: OBS, DEL, DATA, ERR, CRAWL — one agent per group, parallel.
- [ ] **Step 2:** Write results as a status column update inside `dev/audit.md` itself + summary count ("X fixed / Y open / Z design-only").
- [ ] **Step 3:** Commit: `docs(audit): verified register — N open defects confirmed`

### Task B.2: Drift matrix — design/*.md vs code

- [ ] **Step 1:** Extend the baseline table (top of this plan) into `docs/design/drift.md`: per design doc, per prescribed mechanism → `{implemented | partial | absent | contradicted-by-code}`. Known seeds: outbox=absent; reconciler=absent; structured LogEvent=absent; readiness gate=absent; vietmis-http=**code ahead of design** (`ingestion-crawler.md:142` says keep Playwright — false).
- [ ] **Step 2:** Fix the design docs found wrong during review (these are DESIGN corrections, cheap now, incidents later):
  - `workflow-orchestration.md`: add reconciler **backfill watermark** ("only prescriptions with exam_date ≥ watermark; watermark initialized to deploy date"), add reconciler to jobs table with cadence.
  - `delivery-and-outbox.md`: add outbox reaper (reset `claimed` older than N min → `pending`, attempts+1); restate delivery as **at-least-once** unless a live test proves Zalo dedups on `dedup_key`.
  - `readme.md` §5.3/§5.4: collapse dual retry machinery — outbox alone owns attempts/backoff/dead-letter; events get claim/reaper/reconcile only. Fix Goal 1 "exactly once" wording. Fix dedup-key format drift (`workflow-orchestration.md:104`).
  - `platform-and-deploy.md`: split liveness (autoheal input) from readiness (first-crawl gate) — readiness must NEVER feed autoheal; drop `/metrics`+prom-client and "or Loki" — commit to json-file logs + rotation + rclone→R2 and SQL-view metrics.
  - `ingestion-crawler.md`: vietmis-http is the ingestion path of record; Playwright remains only for downloads + medicines-sync; add zero-rows volume floor + vietmis-login as named failure modes.
  - `inbound-webhook.md`: admin commands become durable command rows polled by scheduler (no cross-container in-process calls).
- [ ] **Step 3:** Commit: `docs(design): correct reconciler/outbox/readiness/ingestion flaws found in review`

---

## Phase C — Priority 2: email warning on ANY critical failure (small code, do before the big builds)

Everything here reuses the existing healthcheck module. No new containers.

### Task C.1: Turn the existing alerting ON

**Files:** Modify `docker-compose.prod.yml:312`, `backend/src/shared/config.ts`.

- [ ] `HEALTHCHECK_ENABLED` default `true`; verify SMTP env (`NC_SMTP_*`) present in `secrets.production.env` via `sops exec-env secrets.production.env 'printenv | grep NC_SMTP_'` locally (no plaintext file).
- [ ] Add container HEALTHCHECK to `backend-api` in compose (`curl -f localhost:PORT/health`) — scheduler already has one; api has none.
- [ ] Commit: `ops: enable healthcheck alerting by default; add api container healthcheck`

### Task C.2: Fast evaluate loop with persisted state (transition-only, flap-safe)

**Files:** Create `backend/src/services/healthcheck/alert-loop.ts`, test `backend/tests/unit/healthcheck/alert-loop.test.ts`; modify `backend/src/db/schema.sql`, `scheduler.ts`.

**Interfaces:** Consumes existing `getHealthReportSnapshot(): Promise<HealthReport>` and `sendAlertEmail(subject, body)`. Produces `runAlertLoop(): Promise<RunResult>` registered as cron.

- [ ] **Step 1:** DDL in `schema.sql`:

```sql
CREATE TABLE IF NOT EXISTS health_state (
  check_name    text PRIMARY KEY,
  severity      text NOT NULL,            -- ok | degraded | down
  since         timestamptz NOT NULL DEFAULT now(),
  last_alerted  timestamptz
);
```

- [ ] **Step 2:** Failing tests first: transition ok→down alerts; down→down within suppression window (6h) does NOT re-alert; down→ok sends recovery email; flapping ok→down→ok→down inside one evaluation window alerts once.
- [ ] **Step 3:** Implement: every 10 min (`*/10 * * * *` in `scheduler.ts`, wrapped in `runService("alert-loop", …)`), snapshot → diff vs `health_state` → email only on transition or suppression-window expiry → upsert state.
- [ ] **Step 4:** `npx vitest run --project=unit tests/unit/healthcheck/alert-loop.test.ts` → PASS. Commit.

### Task C.3: The four missing critical probes (your named fears)

**Files:** Modify `backend/src/services/healthcheck/probes.ts`, `report.ts`; tests in `backend/tests/unit/healthcheck/`.

- [ ] **Probe: token refresh failed** — read `scheduler_run_log` for `cron-zalo-token-refresh`: last run failed OR no success in 9h → `down`. (Existing `getZaloRefreshStatus` covers staleness; add the immediate-failure read.) PLUS direct hook: in the token-refresh catch path (`scheduler.ts:358-360` region) call `sendAlertEmail` immediately (throttle 1/4h via `health_state.last_alerted`) — token failure must not wait for the loop.
- [ ] **Probe: token expired/near-expiry** — exists (`/health/zalo-token`, <2h → 503). Wire the same check into the report snapshot if not already a dimension.
- [ ] **Probe: no new incoming patients/prescriptions (silent-empty crawl)** — SQL floor: no new prescription rows in 48h **counting only clinic working days** (work-hours config exists in `clinic_config`) → `down`. This catches selector-drift-returns-empty, which today is a GREEN run.
- [ ] **Probe: Playwright/Chromium consistently failing** — last N (=6, ≈30 min) consecutive `cron-incremental-prescription-refresh` runs failed → `down`. Distinct from freshness probe: fires on repeated crash, not just staleness.
- [ ] **Probe: vietmis login failure** — record login outcome distinctly (crawler + vietmis-http both have login paths); 2 consecutive login failures → `down` with its own check_name so the alert says "login broken" not "crawl broken".
- [ ] Tests per probe (fixture rows in `scheduler_run_log` / prescriptions), then implement, then `npm test` PASS. Commit per probe or as one reviewed unit: `feat(health): critical-failure probes — token, silent-empty, crawl-crash, login`.

---

## Phase D — Priority 3: logger with severity + filtering

### Task D.1: Structured JSON logger (keep the custom logger, change the format)

**Files:** Modify `backend/src/shared/logger.ts`; tests `backend/tests/unit/shared/logger.test.ts`. **Produces** (later phases rely on): `logger.info|warn|error(service, msg, meta?)` unchanged signature, but file lines become one JSON object each: `{"ts":"…","level":"warn","service":"scheduler","msg":"…","correlationId":"…?","meta":{…}}`.

- [ ] JSON-lines file output; console stays human-readable in dev (`NODE_ENV !== 'production'`).
- [ ] Size-based rotation: `app.log` → roll at 10 MB, keep 5 files. No new dependency if trivial (`fs.stat` on write, rename cycle); dependency only if tests show the trivial version racy.
- [ ] Add optional `correlationId` (crawl runs and workflow runs generate one per run; pass through meta — no AsyncLocalStorage magic in v1).
- [ ] Wire `setDbLogger` (exists, unwired at `logger.ts:33`): warn+error rows → new `ops_log` table (DDL: `id, ts, level, service, msg, meta jsonb`) so nurses/operator can FILTER BY SEVERITY in NocoDB. Daily prune >30 days inside `cron-daily-maintenance`.
- [ ] TDD steps per template; commit: `feat(logger): JSON lines, rotation, severity DB sink`.
- [ ] End with: write `docs/superpowers/plans/2026-XX-XX-logger.md` ONLY if scope grows beyond above (else this task is self-contained).

---

## Phase E — Priority 1: monitor system (business + ops visibility)

No Prometheus. SQL views over tables that already exist + the email digest that already exists.

### Task E.1: Metric views + digest extension

**Files:** Modify `backend/src/db/schema.sql` (views), `backend/src/services/healthcheck/render.ts` + `run.ts`; tests unit + integration.

- [ ] Views: `v_weekly_new_patients` (count by ISO week), `v_daily_messages` (sent/failed/skipped by day from `zalo_messages`), `v_job_health` (per job: last success age, failure count 24h from `scheduler_run_log`), `v_workflow_backlog` (pending events by age from `patient_workflow_events`).
- [ ] Extend daily 07:00 email: business block — new patients this week vs last, messages sent/failed yesterday, per-job table, backlog count. Numbers answer "how much data are we handling" without opening a terminal.
- [ ] Expose same views read-only in NocoDB (`noco:sync` path) — free dashboard, no new container.
- [ ] `/health/report` gains `business` section (same queries, cached 5 min).
- [ ] Commit: `feat(monitor): SQL metric views + business digest`.

---

## Phase F — Priority 4: patient event log + recovery (the big one — outbox + reconciler)

**Honest scope note:** the event log can rebuild all DOWNSTREAM state (workflow stages, tags, what was sent/skipped) from `patient_workflow_events` + `zalo_messages` + `outbox_messages` after any shutdown. It canNOT conjure UPSTREAM data — new patients exist only inside vietmis until crawled. "No full rescan" is delivered by the incremental crawl watermark (already exists: 5-min incremental refresh) + stale-job recovery (already exists), not by the event log. Plan promises: crash at any point → no lost message intent, no duplicate send beyond at-least-once, no full vietmis rescan, tags rebuildable.

### Task F.1: Write the detailed sub-plan (gate: Phase B done)

- [ ] Using corrected design docs (Task B.2) + verified audit statuses, write `docs/superpowers/plans/2026-XX-XX-outbox-delivery.md` covering, in TDD task granularity:
  1. `outbox_messages` DDL (design readme §5.4) + **reaper** + single retry stack (outbox-only attempts/backoff/dead).
  2. Producers switched to enqueue-in-same-transaction (3 workflow handlers + booking confirm in `index-api.ts:620,634` — currently fire-and-forget).
  3. Worker loop in scheduler (`FOR UPDATE SKIP LOCKED` claim, exact design SQL), `dead` → immediate alert email via Phase C loop.
  4. Reconciler with **watermark table** + cron row; first-deploy watermark = deploy timestamp (prevents the mass-historical-notification incident found in review).
  5. Tags-rebuild job (`clients.tags` derivable from events — currently claimed, not implemented).
  6. Recovery runbook section for `docs/operations/runbook.md`: "box died for N days — what runs, in what order, what to check" (startup stale-job recovery → incremental crawl → reconciler → outbox drain).
- [ ] Execute that plan via subagent-driven-development.

---

## Phase G — Priority 5: recommended necessary work (ordered)

1. - [ ] **Wire vietmis-http into `incremental-prescription-refresh`** (sub-plan; `services/scheduler/incremental-prescription-refresh.ts:12-23` currently imports the browser). Removes Chromium from the 5-min path — kills the dominant RAM spike + an entire class of "chromium/playwright failed" alerts at the source. Playwright stays for downloads + medicines-sync only.
2. - [ ] **Fix R2 backup 403** (`production-deploy.md:73-79`) — until fixed, real DR = local disk on same host. Then add restore rehearsal to `verification.md` + state RPO (24h) / RTO explicitly in `backup-restore.md`.
3. - [ ] **Deploy rollback procedure** in `operations/deploy.md`: bad-commit-on-master flow (git revert + wait for pull cycle; how to pause the auto-pull timer; how to check "old container still running vs half-deployed"). Master merge = prod within minutes — document the gate: merge to master only after `verification.md` checklist on dev.
4. - [ ] **Security page** (`architecture/security.md`): NocoDB = full patient DB behind one password on public internet → put behind Cloudflare Access (free, no new container) or IP allowlist; MinIO S3 public exposure review; secrets-rotation note (SOPS age keys, Zalo app secret, DB passwords — who/when); the Google-Sheet booking dual-write is a PII surface — document retention or kill it.
5. - [ ] **Zalo retry with backoff**: consume the existing `ZaloApiError.isRetryable` (`shared/zalo/errors.ts`) inside the outbox worker (Phase F) — bounded exponential backoff there; do NOT add a circuit breaker (over-engineering at this volume).
6. - [ ] **Disk watch probe** (Phase C loop gains one more check): `df` threshold 85% on the data mount → `down`. Single-VM's likeliest total-outage cause; currently watched by nothing.

---

## Execution order & gates

```
0 → A (docs truth)         — no code risk, do immediately
B (audit + drift)          — parallel with A after Task A.2
C (alerting)               — right after B.1 confirms probe substrate; SMALLEST code, kills fears 1-3
D (logger)                 — independent, any time after C
E (monitor)                — after C (reuses loop/digest)
F (outbox/reconciler)      — GATED on B.2 design corrections; own sub-plan
G                          — G.1 (vietmis-http) and G.2 (R2) can start parallel with D/E; rest after F
```

## Self-review notes

- Priorities mapped: P1→Phase E, P2→Phase C, P3→Phase D, P4→Phase F, P5→Phase G. Docs asks → Phases 0/A. "Unknown code status / drift" → Phase B.
- Phases C/D/E specify concrete code; Phase F deliberately gates full TDD detail behind its own plan (design corrections must land first — writing outbox code against the flawed design reproduces the reviewed incidents).
- No placeholder work items hide inside "rewrite doc" tasks: each names its source-of-truth files.
