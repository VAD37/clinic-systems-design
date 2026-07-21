# docs/ — Index

> **Precedence rule:** on infra facts, `docs/operations/` (`deploy.md`) wins; on failure
> behavior, `docs/operations/troubleshooting.md` wins; `docs/design/` is **target-state,
> never current-state**. When any other doc contradicts these, the doc is wrong.

Status badges: **CURRENT** (describes the repo/prod as it is) · **TARGET-DESIGN** (design
of record, not yet built) · **HISTORICAL** (point-in-time record, kept for reference) ·
**STALE-DO-NOT-TRUST** (known wrong, pending rewrite) · **ARCHIVE** (dead, tombstoned).
"Last verified" = date the content was checked against source/prod; *unverified* = listed
but not re-checked during the 2026-07-21 cleanup.

## operations/ — operator-facing current truth

| Path | Purpose | Status | Last verified |
|---|---|---|---|
| `operations/deploy.md` | Prod stack reference: containers, routes, backups, host boot (DR + from-scratch), deploy model, SSH/firewall | CURRENT | 2026-07-21 |
| `operations/troubleshooting.md` | Known prod gotchas + deliberate trust trade-offs ("is this a bug?" FAQ) | CURRENT | 2026-07-21 |

## architecture/ — current-state architecture

| Path | Purpose | Status | Last verified |
|---|---|---|---|
| `architecture/overview.md` | Containers, real cron jobs, watchdog layers, typed data-flow diagrams, invariants — replaces the deleted `dev/architecture.md` | CURRENT | 2026-07-21 |
| `architecture/README.md` | Directory index | CURRENT | 2026-07-21 |

## services/ — per-service contracts

| Path | Purpose | Status | Last verified |
|---|---|---|---|
| `services/backend-api.md` | Public miniapp API: routes, soft-auth, pools, Redis cache, healthcheck cron | CURRENT | 2026-07-21 |
| `services/crawler.md` | Migration/refresh orchestrator — the only vietmis-crawler ↔ db-sync bridge | CURRENT | 2026-07-21 |
| `services/db-sync.md` | Pure DB write layer (typed structs → Postgres/MinIO/NocoDB) | CURRENT | 2026-07-21 (file map only) |
| `services/healthcheck.md` | Daily health report + alerting (runs inside backend-api) | CURRENT | 2026-07-21 |
| `services/scheduler.md` | **Stub** — 5-line verified truth; previous body was fiction | STALE-DO-NOT-TRUST (stub is accurate) | 2026-07-21 |
| `services/vietmis-crawler.md` | Pure Playwright scraper contract for clinic.vietmis.vn | CURRENT | 2026-07-21 (file map only) |
| `services/vietmis-http.md` | Browser-free HTTP client for vietmis — built, parity-verified, **not yet wired** | CURRENT | 2026-07-21 |
| `services/workflows.md` | **Stub** — 5-line verified truth; previous body was fiction | STALE-DO-NOT-TRUST (stub is accurate) | 2026-07-21 |
| `services/zalo-library.md` | Shared Zalo OA/ZBS API client library (auth, send, errors, templates) | CURRENT | 2026-07-21 |
| `services/zalo-webhook.md` | Inbound OA webhook — **service DISABLED in prod** (`profiles: [disabled]`) | CURRENT | 2026-07-21 |

## design/ — target-state system design (never current-state)

| Path | Purpose | Status | Last verified |
|---|---|---|---|
| `design/readme.md` | Target architecture index: 8 systems, goals, shared contracts | TARGET-DESIGN | — |
| `design/data-and-contracts.md` | System 2: schema of record, branded IDs, error taxonomy, outbox/event DDL | TARGET-DESIGN | — |
| `design/delivery-and-outbox.md` | System 4: transactional outbox + durable delivery worker | TARGET-DESIGN | — |
| `design/inbound-webhook.md` | System 6: OA webhook target design (service currently disabled) | TARGET-DESIGN | — |
| `design/ingestion-crawler.md` | System 1: crawler ingestion design (stale vs vietmis-http — must-fix G8/R9) | TARGET-DESIGN | — |
| `design/observability.md` | System 7: logs/metrics/health/alerting design | TARGET-DESIGN | — |
| `design/platform-and-deploy.md` | System 8: compose topology, tunnel routing, secrets, backups (host identity fixed 2026-07-21) | TARGET-DESIGN | — |
| `design/public-api.md` | System 5: public API target design | TARGET-DESIGN | — |
| `design/workflow-orchestration.md` | System 3: cron + reconciler + patient state machine (reconciler flaws: must-fix R1) | TARGET-DESIGN | — |

## dev/ — standards, registers, historical runbooks

| Path | Purpose | Status | Last verified |
|---|---|---|---|
| `dev/standards.md` | TypeScript rules + TDD mandate + vitest project layout | CURRENT | 2026-07-21 |
| `dev/must-fix.md` | Tracked register of all 2026-07 review findings (G/R/M) with severity + fix phase | CURRENT | 2026-07-21 |
| `dev/audit.md` | File:line defect register from the 2026-07 review (OBS/DEL/DATA/ERR/CRAWL) | CURRENT | per-ID verification pending |
| `dev/system-design-review.md` | Narrative staff-level reliability review (point-in-time) | HISTORICAL | — |
| `dev/migration-do.md` | One-time GCP→(DO)→clinic-0 migration runbook + actual-outcome record | HISTORICAL | 2026-07-21 |

(`dev/architecture.md` — the old fictional architecture doc — was **deleted** 2026-07-21;
its replacement is `architecture/overview.md`.)

## clinic/ — clinic operational content

| Path | Purpose | Status | Last verified |
|---|---|---|---|
| `clinic/faq.md` | Clinic FAQ (hours, address, services) + some infra access notes | CURRENT | unverified |
| `clinic/chat-templates.md` | Stage-1 Zalo chat message templates | HISTORICAL | unverified |
| `clinic/client-flow.md` | Stage-1 patient journey description | HISTORICAL | unverified |
| `clinic/intake-form-fields.md` | Stage-1 intake form field definitions | HISTORICAL | unverified |

## research/ + agents/ — vietmis + Zalo reference material

| Path | Purpose | Status | Last verified |
|---|---|---|---|
| `research/README.md` | Index of vietmis site exploration findings | CURRENT | unverified |
| `research/zalo-zbs-api-reference.md` | Zalo ZBS API reference (templates, endpoints, error codes) | CURRENT | unverified |
| `agents/README.md` | Index of agent-generated vietmis discovery docs | CURRENT | unverified |
| `agents/vietmis-endpoints.md` | Probe results: vietmis form targets + POST actions | CURRENT | unverified |
| `agents/vietmis-site-findings.md` | Scout findings: vietmis nav structure | CURRENT | unverified |
| `agents/vietmis-xhr-map.md` | XHR/API endpoint map from network interception | CURRENT | unverified |

## archive/ — dead docs, tombstoned

| Path | Purpose | Status | Last verified |
|---|---|---|---|
| `archive/backend-overview.md` | Old dev quick-reference — commands herein are dead; see CLAUDE.md Commands | ARCHIVE | 2026-07-21 |
| `archive/launch-checklist.md` | Stage-1 launch checklist | ARCHIVE | — |
| `archive/stage1-scope.md` | Stage-1 scope definition | ARCHIVE | — |

## superpowers/ — executed plans + specs (append-only)

| Path | Purpose | Status | Last verified |
|---|---|---|---|
| `superpowers/plans/2026-03-29-crawler-db-separation.md` | Executed implementation plan | HISTORICAL | — |
| `superpowers/plans/2026-04-03-patient-workflow-events.md` | Executed implementation plan | HISTORICAL | — |
| `superpowers/specs/2026-03-29-crawler-db-separation-design.md` | Design spec for the above | HISTORICAL | — |
| `superpowers/specs/2026-04-03-daily-maintenance-design.md` | Daily-maintenance job design spec | HISTORICAL | — |
| `superpowers/specs/2026-04-03-patient-workflow-events-design.md` | Workflow-events design spec | HISTORICAL | — |
