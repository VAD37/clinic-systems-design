---
name: db-sync-service
description: Service contract for the pure database write layer — accepts typed structs and writes to Postgres or MinIO with zero Playwright imports.
---

# DB-Sync Service

> Status: CURRENT — verified 2026-07-21 (file map checked against `backend/src/services/db-sync/`; API sections not line-verified)

Typed structs → SQL. Pure database write layer.

**Rule: zero Playwright imports.** Every function accepts TypeScript types and writes to Postgres or MinIO. It has no knowledge of browsers, page navigation, or session state.

**Shared contracts:** [backend/src/shared/schema.ts](../../backend/src/shared/schema.ts) · [backend/src/shared/config.ts](../../backend/src/shared/config.ts)

---

## File map

| File | Purpose |
|---|---|
| `upsert-patients.ts` | Write patients + files to DB. Change-detection query helpers. |
| `upsert-prescriptions.ts` | Write prescriptions + medicines to DB. |
| `minio.ts` | MinIO upload helpers — `uploadFile`, `uploadBuffer`, `ensureBucket`. |
| `clients.ts` | `syncClientsFromVietmis()` — periodic client demographics sync from vietmis_patients. |
| `noco-client.ts` | NocoDB upload helper — `uploadPatientPhoto()` posts a thumbnail to NocoDB `/storage/upload`, returns the attachment array for `clients.profile_photo`. |

---

## Upsert order guarantee

Always call in this order — FK dependencies:

```
1. upsertClientFromProfile(profile)       → clients row (returns UUID)
2. upsertVietmisPatient(profile, clientId) → vietmis_patients
3. updatePatientImage(code, url, key)      → update image fields after MinIO upload
4. upsertPatientFile({ ... }) × N          → vietmis_patient_files
```

For prescriptions:
```
1. upsertVietmisPrescription(listRow, detail)        → vietmis_prescriptions
2. upsertPrescriptionMedicines(code, medicines) × N  → vietmis_prescription_medicines
```

---

## Change detection columns

Two columns exist specifically to avoid redundant file downloads:

| Table | Column | Purpose |
|---|---|---|
| `vietmis_patients` | `image_url_vietmis` | Original URL from vietmis (not MinIO). Compare with scraped `profile.imageUrl` on refresh. |
| `vietmis_patient_files` | `source_url` | Original file URL from vietmis. Compare with scraped `file.downloadPath` on refresh. |

If scraped URL differs from stored value (or MinIO key is null) → re-download and re-upload.

Query helpers for change detection:
- `getPatientImageInfo(code)` → `{ image_url_vietmis, image_minio_key } | null`
- `getPatientFileSourceUrls(code)` → array of `{ title, file_date_raw, source_url, minio_key }`

---

## COALESCE guards

All upserts use `ON CONFLICT ... DO UPDATE` with guards to prevent overwriting good data with empty/null:

- `client_id` — `COALESCE(existing, new)` — never change once set
- `image_url`, `image_minio_key` — updated only by `updatePatientImage()`, not the main upsert
- `image_url_vietmis` — always updated (fresh vietmis URL, used for change detection)
- `created_date_raw`, `last_exam_date_raw` — `COALESCE(NULLIF(new, ''), existing)` — keep existing if new is empty string

---

## Gap detection helpers

Used by `crawler/integrity-check.ts`:

- `getAllPatientCodes()` → all `patient_code` values in DB
- `getAllPrescriptionCodes()` → all `prescription_code` values in DB
- `getMaxPatientCode()` → highest `patient_code` (for refresh early-stop)

---

## Healthy run looks like

db-sync is a library — it has no process or run of its own; a "healthy run" is its
caller's run (the crawler service / scheduler jobs). Within one, healthy behavior is:
upserts return without throwing, re-runs are no-op-idempotent (same input twice ⇒ same
rows, `last_synced_at` advances, COALESCE guards keep existing values), and MinIO
uploads flip `vietmis_patient_files.upload_status` `pending → uploaded`. Tables
written: `clients`, `vietmis_patients`, `vietmis_prescriptions`,
`vietmis_prescription_medicines`, `vietmis_patient_files` (+ MinIO objects, NocoDB
attachment uploads). db-sync logs little itself — errors surface in the calling job's
log lines and its `scheduler_run_log.error_msg`.

## Validate

Dev — pure transforms in unit; write paths against `clinic_test` in integration:

```bash
cd backend && npx vitest run --project=unit tests/unit/db-sync/
cd backend && npm run test:integration      # includes tests/integration/db-sync/
```

Prod — freshness advancing proves the whole write path:

```bash
docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c \
  "SELECT max(last_synced_at) FROM vietmis_patients;
   SELECT max(last_synced_at) FROM vietmis_prescriptions;
   SELECT count(*) FROM vietmis_patient_files WHERE upload_status='failed';"
# max(last_synced_at) should be recent (advances with crawls); failed uploads ~0
# (daily maintenance retries missing uploads).
```
