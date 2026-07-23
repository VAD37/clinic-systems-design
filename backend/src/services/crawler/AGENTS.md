# Crawler Service — Agent Instructions

Migration and refresh orchestrator. This service is the **only** place that imports from both `vietmis-crawler/` (scraper) and `db-sync/` (DB) together.

**Up:** [AGENTS.md](../../../../AGENTS.md) · [README.md](../../../../README.md)
**Siblings:** [vietmis-crawler/AGENTS.md](../vietmis-crawler/AGENTS.md) · [db-sync/AGENTS.md](../db-sync/AGENTS.md)
**Shared contracts:** [shared/schema.ts](../../../shared/schema.ts) · [shared/config.ts](../../../shared/config.ts)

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
| [index.ts](index.ts) | CLI entry point — parses `--action=`, dispatches to modules |
| [single.ts](single.ts) | Per-patient + per-prescription sync pipeline with change detection |
| [http-bootstrap.ts](http-bootstrap.ts) | HTTP-only "crawl from the beginning" — discovers patients + prescriptions by draining the vietmis list over HTTP, no browser |
| [migration.ts](migration.ts) | One-time full migration (`runMigratePatients`, `runMigratePrescriptions`) |
| [refresh.ts](refresh.ts) | Incremental refresh (`runRefreshPatients`, `runRefreshPrescriptions`, `runFullRefresh`) |
| [medicines.ts](medicines.ts) | Medicines catalog scrape → DB upsert orchestrator |
| [patient-freshness.ts](patient-freshness.ts) | Detect create/exam-date mismatches between vietmis list rows and the DB snapshot |
| [patient-image-sync.ts](patient-image-sync.ts) | Patient profile image download + MinIO sync helper |
| [integrity-check.ts](integrity-check.ts) | Gap checker (`runIntegrityCheck`) — runs inside `cron-daily-maintenance` |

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

Schedule: no separate weekly/Sunday cron exists. `runIntegrityCheck` runs **inside** `cron-daily-maintenance` (daily 02:00 VN), invoked from [../scheduler/daily-maintenance.ts](../scheduler/daily-maintenance.ts). Cadence is code-only — edit `scheduler.ts` + redeploy to change.

---

## CLI actions (`index.ts`)

```bash
# Named shortcuts (backend/package.json) — all wrap crawler/index.ts:
npm run migrate:patients          # --action=migrate-patients
npm run migrate:prescriptions     # --action=migrate-prescriptions
npm run refresh:patients          # --action=refresh-patients
npm run refresh:prescriptions     # --action=refresh-prescriptions
npm run refresh:full              # --action=full-refresh
npm run crawler:http-bootstrap    # --action=http-bootstrap (HTTP-only, no browser)

# Pass flags by appending after `--`:
npm run migrate:patients -- --limit=N --codes=BN...

# Actions with no shortcut (e.g. integrity-check) — invoke crawler/index.ts directly:
npx tsx src/services/crawler/index.ts --action=integrity-check
```

There is no `npm run migrate` script. `npm run crawler` runs **vietmis-crawler/index.ts** (debug/discovery actions only) — it does **not** dispatch migrate/refresh/integrity actions.

---

## Test scratch space

Use `BN260225002` and `DT260225004` for integration tests — same as vietmis-crawler.
See [vietmis-crawler/AGENTS.md](../vietmis-crawler/AGENTS.md) for test patient details.
