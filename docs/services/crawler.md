---
name: crawler-service
description: Service contract for the migration and refresh orchestrator — the only service that bridges vietmis-crawler (scraper) and db-sync (DB writes).
---

# Crawler Service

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
| `migration.ts` | One-time full migration (`runMigratePatients`, `runMigratePrescriptions`) |
| `refresh.ts` | Incremental refresh (`runRefreshPatients`, `runRefreshPrescriptions`, `runFullRefresh`) |
| `integrity-check.ts` | Weekly gap checker (`runIntegrityCheck`) |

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

Weekly. Loads ALL codes from vietmis (full pagination) — may take several minutes.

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

Schedule: weekly Sunday 03:00 VN (hardcoded in scheduler.ts — TODO: move to clinic_config).

---

## CLI actions (`index.ts`)

```bash
npm run migrate -- --action=migrate-patients [--limit=N] [--codes=BN...]
npm run migrate -- --action=migrate-prescriptions [--limit=N]
npm run migrate -- --action=refresh-patients [--days=N]
npm run migrate -- --action=refresh-prescriptions
npm run migrate -- --action=full-refresh [--days=N]
npm run migrate -- --action=integrity-check
```

---

## Test scratch space

Use `BN260225002` and `DT260225004` for integration tests.
See [docs/services/vietmis-crawler.md](vietmis-crawler.md) for full test patient details.
