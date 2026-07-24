---
name: crawler-service
description: Service contract for the migration and refresh orchestrator — the only service that bridges vietmis-crawler (scraper) and db-sync (DB writes).
---

# Crawler Service

> Status: CURRENT — verified 2026-07-21 (file map, CLI, and integrity-check wiring checked against source)

Migration and refresh orchestrator. This service is the **only** place that imports from both `vietmis-crawler/` (scraper) and `db-sync/` (DB) together.

**Siblings:** [docs/services/vietmis-crawler.md](vietmis-crawler.md) · [docs/services/db-sync.md](db-sync.md)  
**Shared contracts:** [backend/src/shared/schema.ts](../../backend/src/shared/schema.ts) · [backend/src/shared/config.ts](../../backend/src/shared/config.ts)

---

## Architecture rule

```
vietmis-crawler/ → typed structs  →  crawler/  →  db-sync/
                                      ↑
                              owns Page + BrowserContext
                              wires scrape → upsert → file sync
```

`vietmis-crawler/` never imports db-sync. `db-sync/` never imports Playwright. This file is the only bridge.

---

## File map

| File | Purpose |
|---|---|
| `index.ts` | CLI entry point — parses `--action=`, dispatches to modules |
| `single.ts` | Per-patient + per-prescription sync pipeline with change detection |
| `http-bootstrap.ts` | Browser-free from-scratch crawl (`--action=http-bootstrap`) — drains the prescription list over HTTP → idempotent upserts. See below. |
| `http-patient-files.ts` | Browser-free twin of `single.ts`'s `syncPatientFiles`: fetch patient image + attached files over HTTP (`VietmisClient.fetchAsset`) → `uploadBuffer` to MinIO, same change-detection. Used by `http-bootstrap`. |
| `migration.ts` | One-time full migration (`runMigratePatients`, `runMigratePrescriptions`) |
| `refresh.ts` | Incremental refresh (`runRefreshPatients`, `runRefreshPrescriptions`, `runFullRefresh`) |
| `integrity-check.ts` | Gap checker (`runIntegrityCheck`) — runs inside daily maintenance, see below |
| `medicines.ts` | Medicines catalog orchestrator — `syncMedicinesFromList` (used by `cron-medicines-sync`) |
| `patient-freshness.ts` | List-row freshness types + comparison helpers for the refresh path |
| `patient-image-sync.ts` | Patient image / NocoDB `profile_photo` sync state helpers |

---

## Per-patient sync flow (`single.ts`)

```
syncOnePatient(page, context, code, opts?):
  1. scrapePatientProfile(page, code)           ← vietmis-crawler
  2. sanitizeProfile(raw)
  3. toSchemaProfile() — map PatientProfile → CrawlerPatientProfile (field name conversion)
  4. upsertClientFromProfile(profile)           ← db-sync
  5. upsertVietmisPatient(profile, clientId)    ← db-sync (stores image_url_vietmis)
  6. if profile.imageUrl != stored image_url_vietmis OR minio_key is null:
       downloadImage(context, ...)              ← vietmis-crawler
       uploadFile(...)                          ← db-sync/minio
       updatePatientImage(...)
  7. for each file in profile.attachedFiles:
       if source_url changed OR minio_key is null:
         downloadAttachedFile(context, ...)     ← vietmis-crawler
         uploadFile(...)                        ← db-sync/minio
         upsertPatientFile({ source_url, ... })
```

`opts.createdDateRaw` / `opts.lastExamDateRaw` — pass when available from list page (refresh path).
Left empty for single-patient sync; DB keeps existing values via COALESCE guard.

---

## Type conversion note

`scrapePatientProfile` returns internal `PatientProfile` (browser-side field names: `patientId`, `ageBirth`, `phone`, `gender`).
`toSchemaProfile()` in `single.ts` converts to `CrawlerPatientProfile` (canonical names: `patientCode`, `ageBirthRaw`, `phoneRaw`, `genderRaw`) and computes `phoneNormalized`.

---

## Refresh passes (`refresh.ts`)

Daily cron runs two passes (idempotent — safe to re-run):

**Pass 1 — Patients (`runRefreshPatients`):**
- Queries `MAX(patient_code)` from DB for early-stop comparison
- Calls `collectRefreshRows(page, maxCode, cutoffPrefix)` (early-stop algorithm)
- Syncs each returned row via `syncOnePatient` with list row date data

**Pass 2 — Prescriptions (`runRefreshPrescriptions`):**
- Calls `extractPrescriptionListRows(page)` from current page
- Syncs each row via `syncOnePrescription`

`runFullRefresh(page, ctx, days)` runs both passes sequentially.

---

## HTTP-only from-scratch bootstrap (`http-bootstrap.ts`)

`npm run crawler:http-bootstrap` (or `tsx src/services/crawler/index.ts --action=http-bootstrap`,
optional `-- --maxPages=N`) does a **browser-free "crawl from the beginning"**: it uses the
HTTP-only `vietmis-http` client (`createVietmisClient()`, no Playwright/Chromium) to drain the
prescription list via `scanPrescriptionListPages`, collect the distinct patient + prescription
codes each row carries, and sync each one through the **same idempotent db-sync upserts** the
5-min incremental refresh uses (`writeOnePatientProfile` / `writeOnePrescription` →
`ON CONFLICT (patient_code) / (prescription_code)`).

- **Same idempotent path as the 5-min refresh** — re-running restores a hard-deleted row without
  creating duplicates. There is no new write path; this is the dev idempotency harness's entry point.
- **Deterministic** — codes are sorted before syncing; one failing code is counted (`failures`) and
  logged but never aborts the batch.
- **Opens no browser** — the handler never calls `getBrowserContext()`/`getLoggedInPage()`. (The HTTP
  client keeps a headless-login fallback for the auth step only, same as the incremental refresh.)
- **Syncs images + attached files to MinIO — over HTTP** — patient profile images and attached files
  are plain cookie-authenticated vietmis URLs (the browser path only ever did `context.request.get`
  on them), so `syncPatientFilesHttp` (`crawler/http-patient-files.ts`) fetches the bytes via
  `VietmisClient.fetchAsset` and uploads them with `uploadBuffer`, using the **same** URL/MinIO
  change-detection as the browser twin `syncPatientFiles`. No Chromium — so the dev harness fully
  exercises the MinIO round-trip.

**Limitations (deliberately kept on the browser path):**
- **No patient-list scout enumeration** — patients are discovered *only* via the prescription list,
  so a patient with no prescription is not synced here.

Intended for the dev/LAN harness (restore a prod backup → fake-delete → re-run → rows restored),
not a production cron.

## Integrity check (`integrity-check.ts`)

Loads ALL codes from vietmis (full pagination) — may take several minutes.

```
runIntegrityCheck(page, ctx):
  1. collectPatientListRows(page)      → all BN codes on vietmis
  2. getAllPatientCodes()               → all BN codes in DB
  3. missing = vietmis - DB
  4. syncOnePatient for each missing
  5. extractPrescriptionListRows(page) → all DT codes on vietmis
  6. getAllPrescriptionCodes()          → all DT codes in DB
  7. missing = vietmis - DB
  8. syncOnePrescription for each missing
```

Schedule: there is **no standalone integrity cron** — no such job is registered in
`scheduler.ts`. `runIntegrityCheck` runs as a step inside **`cron-daily-maintenance`**
(daily 02:00 VN — see `services/scheduler/daily-maintenance.ts`), and can be invoked
manually via the CLI (`--action=integrity-check`).

---

## CLI actions (`index.ts`)

There is **no `npm run migrate` script.** The real npm scripts (`backend/package.json`)
each invoke `tsx src/services/crawler/index.ts --action=<name>`:

```bash
npm run migrate:patients          # --action=migrate-patients
npm run migrate:prescriptions     # --action=migrate-prescriptions --concurrency=8
npm run migrate:medicines         # --action=migrate-medicines
npm run refresh:patients          # --action=refresh-patients
npm run refresh:prescriptions     # --action=refresh-prescriptions
npm run refresh:full              # --action=full-refresh
npm run crawler:http-bootstrap    # --action=http-bootstrap (browser-free from-scratch crawl)
```

Extra flags pass through after `--` (e.g. `npm run migrate:patients -- --limit=5`,
`npm run crawler:http-bootstrap -- --maxPages=5`).
Actions without an npm shortcut (e.g. `integrity-check`) run directly:
`npx tsx src/services/crawler/index.ts --action=integrity-check`.

> Note: the `crawler` npm script routes to `vietmis-crawler/index.ts` (debug/discovery only),
> **not** this service — so `http-bootstrap` is invoked via the `crawler:http-bootstrap` shortcut
> (or the `--action` form above), never `npm run crawler -- --action=http-bootstrap`.

---

## Production consumers

- **`cron-incremental-prescription-refresh` (every 5 min)** is the production consumer of
  this service: `services/scheduler/incremental-prescription-refresh.ts` calls
  `writeOnePatientProfile` / `writeOnePrescription` / `syncPatientFiles` from `crawler/single.ts`.
- `cron-daily-maintenance` (02:00 VN) and `cron-medicines-sync` (04:00 VN) consume
  `integrity-check.ts` / `medicines.ts`.
- **HTTP ingestion path (wired):** the browser-free `services/vietmis-http/` client
  ([vietmis-http.md](vietmis-http.md)) is now the path of record for
  `cron-incremental-prescription-refresh` (data over HTTP; Chromium launches lazily only
  for image/file downloads), and drives the from-scratch `http-bootstrap` crawl. Playwright
  remains for the heavy sweeps (`cron-daily-maintenance`, `cron-medicines-sync`).

---

## Healthy run looks like

**Production path (5-min incremental refresh, most ticks):** the vietmis activity feed
shows no change and the run short-circuits in ~5–15 s —
`Starting incremental prescription refresh` → `No activity change detected — skipping
prescription scan` — with a `scheduler_run_log` row `ok = t`,
`summary = {"skipped":true,...}`. A tick with new data adds
`Page 1/N: X row(s), Y new`, `Patient refreshed: BN…`, `Prescription synced: DT…`
lines (~35 s observed) and touches `vietmis_patients`, `vietmis_prescriptions`,
`vietmis_prescription_medicines`, `vietmis_patient_files` + MinIO objects.

**CLI actions:** per-patient progress lines from `single.ts`, one summary object at the
end. Durations: single patient seconds; `refresh:*` minutes; `migrate:*` hours (full
Playwright crawl). ⚠ CLI actions currently **exit 0 even on failure** (discarded
`runService` results — audit ERR-1): read the printed summary/log, don't trust `$?`.

⚠ A run that scrapes **zero rows is still a healthy-looking run** — selector drift
produces silence, not failure (audit DATA-2, must-fix G4). See
[../operations/runbook.md](../operations/runbook.md) § vietmis DOM drift.

## Validate

Dev — the `crawler` vitest project (long timeouts; needs a browser + Postgres +
`clinic_test`; uses the `BN2602…`/`DT2602…` scratch records):

```bash
cd backend && npm run test:crawler          # tests/crawler/*.test.ts
```

Prod — the incremental refresh IS the production consumer; check its run-log
([../operations/verification.md](../operations/verification.md) step 9):

```bash
docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c \
  "SELECT ok, started_at, summary FROM scheduler_run_log
    WHERE job_name='cron-incremental-prescription-refresh'
    ORDER BY started_at DESC LIMIT 3;"
```

---

## Test scratch space

Use `BN260225002` and `DT260225004` for integration tests.
See [docs/services/vietmis-crawler.md](vietmis-crawler.md) for full test patient details.
