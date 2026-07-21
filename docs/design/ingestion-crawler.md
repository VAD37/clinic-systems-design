---
name: design-ingestion-crawler
description: System 1 — the Playwright crawler that scrapes vietmis.vn into typed, validated records in Postgres + MinIO.
---

# System 1 — Ingestion (Crawler)

> Status: TARGET-DESIGN (design of record, not current state)

**Read after [`readme.md`](readme.md) and [`data-and-contracts.md`](data-and-contracts.md).**

## Role

Ingestion is the clinic's only bridge to **vietmis.vn**, the paid SaaS that is the source of
record for patients, prescriptions, and medicines. It drives a headless browser, reads the
site's WebForms pages and XHR responses, turns them into typed `Crawler*` structs, and lands
them as **idempotent upserts** in Postgres plus blobs in MinIO. It is a pure *acquisition*
layer: it decides nothing about patient communication and sends no messages. Its single
promise to the rest of the system is that **every record present upstream is landed
downstream, validated, exactly as observed — or the run fails loudly**.

## Domain (what it owns)

- The Playwright session (`browser.ts`, `auth.ts`) and all navigation/pagination of the
  vietmis WebForms UI (`page-helpers.ts`, `intercept.ts`).
- The scrape → parse contract for each entity: patient profiles, prescription list + detail,
  the medicines catalog, and the dashboard activity feed (new-patient/new-presc detection).
- The write path into the `vietmis_*` tables and the patient-file bucket. It **owns the
  upsert logic**; System 2 owns the schema those upserts target.

It does **not** own: the tables' shape or types (System 2), the timers that fire it or any
decision about what to do with a new record (System 3), or anything Zalo.

## Jobs (run by the System 3 scheduler)

| Job | Cadence | What it scrapes | Delegates to |
|---|---|---|---|
| `cron-incremental-prescription-refresh` | every 5 min | activity-gated new/changed prescriptions (list → detail) | `crawler/single.ts` → `db-sync/upsert-prescriptions.ts` |
| `cron-daily-maintenance` | daily 02:00 VN | patient sweep + DB repair + gap detection (missing BN/DT codes) | `crawler/refresh.ts`, `crawler/integrity-check.ts` |
| `cron-medicines-sync` | daily 04:00 VN | medicines catalog (list → detail) | `crawler/medicines.ts` → `db-sync` |
| CLI migrations — `migrate:patients` / `migrate:prescriptions` / `migrate:medicines`, `refresh:*` | on demand | full backfill / bounded re-scrape | `services/crawler/index.ts` |

## Inputs (what it receives, from whom, contract)

- **vietmis.vn HTML + XHR** (the source of record). Untyped DOM and an in-page
  `fetch("/ajaxh.axd")` activity call. **Contract: none upstream** — every field is `unknown`
  until an Ingestion `parse*` validates it. This is the boundary the whole system's data
  integrity rests on.
- **Scheduler trigger** (System 3): a cron tick under a per-job lock and a wall-clock guard.
  Ingestion is single-writer per role by construction (one browser per process).
- **Session cookie file** (`.vietmis-session.json`, via `auth.ts`): restore-or-relogin; path
  from `shared/config.ts`.
- **Config**: all env through `shared/config.ts` (never `process.env`).

## Outputs (what it emits, to whom, contract)

- **Typed `Crawler*` structs** internally: `vietmis-crawler/` returns them; `crawler/` is the
  only place that consumes them alongside `db-sync/`.
- **Postgres rows** (System 2, idempotent): `vietmis_patients`, `vietmis_prescriptions`,
  `vietmis_medicines`, `vietmis_patient_files`. Each scraped raw field keeps a `*_raw` column
  **and** a parsed column — the existing, correct pattern; keep it.
- **MinIO blobs**: patient profile images + prescription/patient attachments.
- **`scheduler_run_log` rows** (append-only, on success **and** failure) — consumed by
  System 7 liveness/health. This is the crawler's own heartbeat.
- **Emits nothing to Workflow.** Per the target design, Ingestion never notifies System 3 that
  a record is "new." The Workflow **reconciler derives** missing delivery events from persisted
  DB state (see [`workflow-orchestration.md`](workflow-orchestration.md), fixes **DEL-4**).
  Ingestion's job ends when a validated row is committed.

## Data contracts & types (reference readme §5 — cite, don't redefine)

- **Branded IDs** — [`readme.md` §5.1](readme.md#51-branded-identifiers-system-2). Scraped
  `patient_code` (`"BN…"`) and `prescription_code` (`"DT…"`) are minted only through the smart
  constructors, reusing the existing `isValidPatientCode` / `isValidPrescriptionCode`
  validators (`\d{9,}` — never hardcode nine digits; the sequential suffix grows unbounded).
- **Error taxonomy** — [`readme.md` §5.2](readme.md#52-domain-error-taxonomy-system-2-used-everywhere).
  Every scrape/parse fault becomes an `AppError { kind:"crawl"|"parse", retryable, … }`;
  functions that can fail return `Result<T>`, never `null`-as-error.
- **Parse-at-the-boundary** — the model is `parseEventPayload`
  (`services/workflows/event-schemas.ts`). Each scraper gains a `parse*(unknown): Result<T>`
  built on **`zod`**, so the struct and its runtime check can never drift. See the boundary
  table in [`data-and-contracts.md`](data-and-contracts.md).
- **Raw + parsed columns**: preserve `next_exam_date_raw` alongside `next_exam_date_at`,
  `created_date_raw` alongside `created_at`, etc. Parsing never destroys the source string.

## Reliability & failure handling

**Already good — preserve these; they are load-bearing:**

- **Idempotent upserts.** `ON CONFLICT (…) DO UPDATE` with `COALESCE`/`NULLIF` guards
  (`db-sync/upsert-patients.ts:37`, `db-sync/upsert-prescriptions.ts:46`) — a re-scrape never
  overwrites good data with empty/null, so every job is safe to re-run.
- **Bad date → `NULL`, never `NOW()`.** A regex-gated `to_timestamp`
  (`upsert-prescriptions.ts:33-38`) NULLs an unparseable date while keeping the `*_raw` string,
  so a garbled cell can't masquerade as a real next-exam timestamp.
- **Per-item error isolation.** One bad prescription doesn't sink the batch
  (`scheduler/incremental-prescription-refresh.ts:213`).
- **Heartbeat on both paths.** A `scheduler_run_log` row is written on success *and* failure;
  wedge detection is the **absence** of that row (`scheduler/liveness.ts:49`), not a status
  flag — a crashed job can't lie about having run.
- **Wall-clock guard + idempotent teardown.** A per-job timeout releases the lock and
  force-closes the browser (`scheduler/crawler-guard.ts:31-40`); `closeBrowser` nulls the
  singletons **first** so a wedged Chromium can't be handed to the next run (`browser.ts:44-46`).

**Defects this design closes (see [`../dev/audit.md`](../dev/audit.md)):**

- **DATA-2** — scraper DOM is `as`-asserted onto `Crawler*` structs with no field validation
  (`vietmis-crawler/prescriptions.ts:174`, `medicines.ts:99`; `activities.ts:85` returns
  `any[]`). *Target:* a `parse*(unknown): Result<T>` per struct, modeled on
  `parseEventPayload`. A vietmis HTML change must **fail loud**, not diverge silently into
  mistyped rows.
- **DATA-6** — `parsePrice` (`crawler/medicines.ts:32`) misparses dot-grouped VND
  (`"1.234.567"` → `1.234`, off by 10⁶). *Target:* locale-aware parse + sanity bound +
  reject-on-fail.
- **DATA-7** — `parseViDate` (`vietmis-crawler/parse-utils.ts:31`) accepts day 1–31 with no
  month bound (`31/02` rolls over). *Target:* per-month day validation.
- **CRAWL-1** — run-**setup** calls (`checkActivityChanged`, `getPageCount`) sit *outside* the
  per-item try (`incremental-prescription-refresh.ts:109,117-120`), so a transient nav blip
  aborts the whole run and recovery waits for the next 5-min tick; there is no backoff
  anywhere. *Target:* bounded retry + backoff around setup.
- **CRAWL-2** — unbounded `page.evaluate` / `locator.count()`, including the in-browser
  `g.fetch("/ajaxh.axd")` that is the **first call of every run** with no timeout
  (`activities.ts:77`). A hang is caught only by the 10-min job guard, maybe the 45-min
  autoheal. *Target:* per-call timeouts via `shared/timeout.ts` `withTimeout`.
- **CRAWL-4** — a boot crash-loop that never writes a *first* run-log row is invisible to
  wedge detection, which keys on the absence of a row (`liveness.ts:54`). *Target:* a
  **readiness gate** on first successful run (System 7 / [`readme.md` §5.7](readme.md#57-health-model-system-7),
  [`observability.md`](observability.md)).
- **ERR-1** — the 8 CLI actions in `services/crawler/index.ts:53-145` discard the
  `runService` `{ok:false}` result, so a failed `migrate`/`refresh`/`integrity` **exits 0 and
  prints nothing** — the largest operator blind spot in Ingestion. *Target:* check
  `result.ok` and `process.exit(1)` on failure.

## Stack

Playwright (headless Chromium, `--no-sandbox`), cheerio, TypeScript (`strict`, `tsx` → `dist`),
Postgres via `pg`, MinIO. **New:** **`zod`** for the `parse*` boundary — the one dependency
this system adds, shared with System 2.

## Current vs Target

| Today | Target |
|---|---|
| Three-layer boundary (`vietmis-crawler` pure Playwright · `crawler` sole bridge · `db-sync` pure SQL) — a real strength | Keep as-is; the boundary is the design |
| DOM `as`-asserted onto `Crawler*` structs; `activities.ts` returns `any[]` (DATA-2) | `parse*(unknown): Result<T>` per struct, zod-backed |
| `parsePrice` breaks on dot-grouped VND (DATA-6); `parseViDate` no month bound (DATA-7) | Locale-aware price parse + bound; per-month date validation |
| Run-setup outside the per-item try, no backoff (CRAWL-1) | Bounded retry + backoff around setup |
| Unbounded `page.evaluate` / in-browser fetch (CRAWL-2) | `withTimeout` on every browser call |
| Boot crash-loop invisible to liveness (CRAWL-4) | Readiness gate on first successful run |
| CLI actions swallow `runService` failure, exit 0 (ERR-1) | Check `result.ok`; non-zero exit on failure |
| Raw scrape faults thrown/null, untyped | `AppError{kind:"crawl"\|"parse"}` + `Result<T>` |
| Idempotent upserts, regex-gated dates, per-item isolation, dual-path run-log, wall-clock guard, idempotent `closeBrowser` | **Unchanged — already correct** |

**Cross-links:** [`readme.md`](readme.md) · [`data-and-contracts.md`](data-and-contracts.md) ·
[`workflow-orchestration.md`](workflow-orchestration.md) (the derive-don't-emit seam, DEL-4) ·
[`observability.md`](observability.md) (readiness gate, run-log health) ·
[`../dev/audit.md`](../dev/audit.md) (DATA-2/6/7, CRAWL-1/2/4, ERR-1).
