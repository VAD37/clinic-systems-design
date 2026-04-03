# Daily Maintenance Job — Design Spec

**Date:** 2026-04-03
**Status:** Approved

---

## Context

The clinic backend currently runs:
- `cron-sync-patients` (02:00 VN) — finds new/changed patients on vietmis.vn, syncs clients exam dates/diagnosis
- `cron-incremental-prescription-refresh` (every 5 min) — fetches new DT codes, refreshes exam dates per prescription
- `cron-integrity-check` (weekly Sunday 03:00 VN) — full gap scan vietmis.vn vs DB

The weekly integrity check is overly expensive (full browser scan of all BN/DT codes) and overlaps with the incremental jobs. More critically, there is no job that detects and repairs **data that was already imported but is now inconsistent** — e.g., a `clients` row whose `last_diagnosis` was accidentally cleared, a `vietmis_patients` row with no `client_id` link, or prescription rows with no diagnosis detail.

**Data hierarchy (source of truth order):**
```
vietmis.vn → vietmis_* tables → clients table
```
Any repair always goes back to vietmis.vn via re-crawl. The `clients` table is the operational table derived from vietmis data. `vietmis_*` tables are write-once from the crawler and never manually edited.

---

## Solution: Two New Daily Jobs + Deprecate Weekly

### Job 1: `cron-daily-maintenance` (03:00 VN)

Pure DB-query-driven gap detection, followed by targeted re-crawl per flagged patient. No full vietmis.vn scan. Uses existing `syncOnePatient()` from `crawler/single.ts` as the repair primitive.

**Checks (in order):**

| # | Check | SQL condition | Repair |
|---|---|---|---|
| 1 | Broken client link | `vietmis_patients WHERE client_id IS NULL` | Re-crawl patient profile → creates/re-links clients row |
| 2 | Stale exam dates | `clients WHERE last_examination_date IS NULL AND EXISTS (SELECT 1 FROM vietmis_prescriptions WHERE patient_code = clients.patient_code)` | Re-crawl patient → refreshClientExamDatesByPatientCode |
| 3 | Missing diagnosis | `clients WHERE last_diagnosis IS NULL AND EXISTS (SELECT 1 FROM vietmis_prescriptions WHERE patient_code = clients.patient_code)` | Same re-crawl pass (combined with check 2 per patient) |
| 4 | Missing prescription detail | `vietmis_prescriptions WHERE diagnosis IS NULL` | Re-crawl prescription detail page for that DT code |
| 5 | Missing file upload | `vietmis_patient_files WHERE minio_key IS NULL` | Re-download from source_url → upload to MinIO |

**Batching:** For checks 1–3, deduplicate by patient_code so each patient is re-crawled at most once per maintenance run even if flagged by multiple checks.

**Toggle:** `clinic_config` key `cron_daily_maintenance_enabled` (JSON `{"enabled": true}`)

**Schedule:** `"0 20 * * *"` (UTC) = 03:00 VN (UTC+7)

---

### Job 2: `cron-gap-detection` (04:00 VN, replaces weekly)

Full patient code list from vietmis.vn vs DB — imports anything truly missing. This is the same `runIntegrityCheck()` logic from `crawler/integrity-check.ts`, just registered on a daily cron instead of weekly.

**No new code** — just re-register existing function at daily cadence.

**Toggle:** `clinic_config` key `cron_gap_detection_enabled` (JSON `{"enabled": true}`)

**Schedule:** `"0 21 * * *"` (UTC) = 04:00 VN (UTC+7)

---

### Weekly Job `cron-integrity-check` — Deprecated

- Remove registration from `scheduler/scheduler.ts`
- Keep `runIntegrityCheck()` function in `crawler/integrity-check.ts` (now called by gap-detection instead)
- Mark `clinic_config` key `cron_integrity_check` as obsolete in `clinic-config.prod.json` comment

---

## New Files

| File | Purpose |
|---|---|
| `backend/src/services/scheduler/daily-maintenance.ts` | Implements `runDailyMaintenance()` — all 5 checks + repair orchestration |
| `backend/src/services/scheduler/__tests__/run-maintenance-test.ts` | Unit tests on `clinic_test` DB |
| `backend/src/services/scheduler/integration/run-maintenance-live-test.ts` | Live DB integration test using `BN260225002` |

---

## Modified Files

| File | Change |
|---|---|
| `backend/src/services/scheduler/scheduler.ts` | Add `cron-daily-maintenance` + `cron-gap-detection` registrations; remove `cron-integrity-check` |
| `backend/src/db/clinic-config.prod.json` | Add default config entries for two new keys; mark old weekly key obsolete |
| `backend/src/db/schema.sql` | Add `cron_daily_maintenance_enabled` + `cron_gap_detection_enabled` seed rows |

---

## Implementation Detail: `runDailyMaintenance()`

```typescript
export async function runDailyMaintenance(): Promise<MaintenanceSummary>
```

```
1. queryBrokenClientLinks()        → string[] (patient_codes)
2. queryStaleDatesOrDiagnosis()    → string[] (patient_codes)
3. Deduplicate patient_codes from 1+2
4. For each patient_code:
     await syncOnePatient(page, ctx, patientCode)    // re-crawl from vietmis.vn
5. queryMissingPrescriptionDetail() → string[] (prescription_codes)
6. For each prescription_code:
     await syncOnePrescription(page, row)            // re-crawl detail page
7. queryMissingFileUploads()        → VietmisPatientFileRow[]
8. For each file:
     download from source_url → upload to MinIO → updatePatientFile(...)
9. Return summary { patientsRepaired, prescriptionsRepaired, filesRepaired, errors[] }
```

All query functions are pure SQL helpers in `daily-maintenance.ts`. Re-crawl functions are imported from `crawler/single.ts` (existing). Browser context opened once, shared across all re-crawl steps, closed at end.

---

## Testing

### Level 1 — Unit tests (`clinic_test` DB, no browser)

File: `backend/src/services/scheduler/__tests__/run-maintenance-test.ts`

Uses `BN990101001`–style seed codes. Tests call query functions + repair functions with mocked crawler.

| Test | Seed | Assert |
|---|---|---|
| Broken client link detected | `vietmis_patients` row with `client_id = NULL` | Query returns the patient code |
| Stale exam dates detected | `clients` with `last_examination_date = NULL` + matching prescription | Query returns the patient code |
| Missing diagnosis detected | Same as above but `last_diagnosis = NULL` | Query returns the patient code |
| Missing prescription detail | `vietmis_prescriptions` with `diagnosis = NULL` | Query returns the prescription code |
| Missing file upload | `vietmis_patient_files` with `minio_key = NULL` | Query returns the file row |
| No false positives | All fields populated correctly | Queries return empty arrays |

Run: `cross-env DB_NAME=clinic_test npx ts-node src/services/scheduler/__tests__/run-maintenance-test.ts`

### Level 2 — Live integration test (live DB, real vietmis.vn)

File: `backend/src/services/scheduler/integration/run-maintenance-live-test.ts`

Uses `BN260225002` (designated safe test patient) and `DT260225004` (safe test prescription).

**Test flow:**
1. Record current good state: read `clients` + `vietmis_patients` for `BN260225002`
2. Corrupt: `UPDATE clients SET last_diagnosis = 'CORRUPTED_TEST', last_examination_date = NULL WHERE patient_code = 'BN260225002'`
3. Run `runDailyMaintenance()` (or call the specific repair step directly)
4. Assert: `clients.last_diagnosis` ≠ `'CORRUPTED_TEST'`, `last_examination_date` IS NOT NULL
5. No explicit teardown — vietmis re-import restores the row to canonical state

**DT260225004 test:**
1. Set `vietmis_prescriptions.diagnosis = NULL WHERE prescription_code = 'DT260225004'`
2. Run maintenance
3. Assert: `diagnosis` is restored (re-crawled from vietmis.vn)

Run: `npx ts-node src/services/scheduler/integration/run-maintenance-live-test.ts`

---

## Config Changes

### `clinic-config.prod.json` additions:
```json
"cron_daily_maintenance_enabled": { "enabled": true },
"cron_gap_detection_enabled": { "enabled": true }
```

### `schema.sql` seed additions:
```sql
INSERT INTO clinic_config (key, value) VALUES
  ('cron_daily_maintenance_enabled', '{"enabled": true}'),
  ('cron_gap_detection_enabled', '{"enabled": true}')
ON CONFLICT (key) DO NOTHING;
```

---

## What This Does NOT Do

- Does not touch `clients.tags` or `clients.agent_notes` (managed by workflows/zalo only)
- Does not re-crawl patients proactively (only when a DB gap is detected)
- Does not delete or archive any data
- Does not run if `cron-sync-patients` or `cron-incremental-prescription-refresh` is currently running (existing lock in `lock.ts`)
