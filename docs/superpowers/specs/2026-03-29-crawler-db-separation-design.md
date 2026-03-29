# Crawler / DB Separation Design

**Date:** 2026-03-29
**Status:** Approved

---

## Context

The vietmis-crawler service currently mixes three concerns in the same files:
- HTML scraping (Playwright)
- Database writes (pg upserts, FK population, MinIO uploads)
- Debug output (Excel exports, console reports)

This makes the crawler untestable without a live DB, creates two competing code paths that both write `clients` rows (`migrate-patients.ts::ensureClientLinked` and `db-sync/clients.ts::syncOnePatient`), and leaves `refresh-patients.ts` never updating `clients` at all.

The goal is clean separation: scraper returns types, db-sync writes DB, integration files handle debug output.

---

## Service Boundaries

### `services/vietmis-crawler/` — pure HTML scraper, no side effects

- Input: Playwright `Page` / `BrowserContext`
- Output: TypeScript types (`CrawlerPatientProfile`, `CrawlerPrescriptionListRow[]`, `CrawlerPrescriptionDetail`, `ActivityItem[]`)
- Zero DB calls, zero MinIO, zero file writes
- All exported functions are safe to call in tests with mock data

**Kept files (scraping only):**
- `auth.ts`, `browser.ts`, `page-helpers.ts`, `parse-utils.ts`, `intercept.ts` — no change
- `patient-detail.ts` — keep `scrapePatientProfile()`, `sanitizeProfile()`, `collectBnCodes()`, `collectPatientListRows()`; remove `crawlerPatientDetail()` (Excel writer)
- `prescriptions.ts` — keep `extractPrescriptionListRows()`; remove `crawlerScrapePrescritions()` (Excel writer)
- `prescription-detail.ts` — keep `scrapePrescDetailTyped()`, `scrapePrescDetail()`; remove `crawlerPrescriptionDetail()` (Excel writer)
- `activities.ts` — keep `fetchPrescriptionActivities()`; remove `crawlerSnapshotActivities()` (moves to integration/)
- `xhr-map.ts`, `scout.ts`, `probe.ts` — keep as debug/inspect tools

**Removed from crawler (logic moves to `db-sync/` or `integration/`):**
- `migrate-patients.ts` — delete entirely
- `migrate-prescriptions.ts` — delete entirely
- `refresh-patients.ts` — delete entirely
- `minio-client.ts` — move to `db-sync/minio.ts`

---

### `services/db-sync/` — all DB + storage writes

- Input: Crawler types (`CrawlerPatientProfile`, `CrawlerPrescriptionDetail`, etc.)
- Output: DB rows, MinIO objects
- Calls crawler scraping functions to get data, then writes in correct order
- This is the only service allowed to write to `clients`, `vietmis_*` tables

**New / changed files:**

```
db-sync/
  upsert-patients.ts       ← upsertClientFromProfile(), upsertVietmisPatient(), upsertPatientFile()
  upsert-prescriptions.ts  ← upsertVietmisPrescription(), upsertPrescriptionMedicines()
  import.ts                ← orchestrates browser → scrape → upsert pipeline
  clients.ts               ← keep syncClientsFromVietmis() for recovery/daily-refresh only
  minio.ts                 ← moved from vietmis-crawler/minio-client.ts
```

---

### `services/vietmis-crawler/integration/` — one-time runners and debug output

- Excel exports, JSON dumps, console reports
- Live crawler tests (run against real vietmis.vn, not seed DB)
- These files already exist; slim down to remove duplicate logic after db-sync refactor
- Crawler never needs a DB connection; integration runners wire up crawler + db-sync together

---

## Import Order (the guarantee)

Every patient import follows this exact sequence. No exceptions, no other code paths.

```
CrawlerPatientProfile  (output of scrapePatientProfile)
  │
  ▼
upsertClientFromProfile(profile)
  ├─ normalizes: parseBirthYear(), mapGender(), phone_normalized
  ├─ INSERT clients ON CONFLICT (patient_code) DO UPDATE  ← clients row ALWAYS first
  └─ returns clientId (UUID)
  │
  ▼
uploadImageToMinio(profile.imageUrl, profile.patientCode)
  └─ returns { image_url, image_minio_key }
  │
  ▼
upsertVietmisPatient(profile, clientId, imageUrl, minioKey)
  ├─ INSERT vietmis_patients with client_id already populated
  └─ ON CONFLICT (patient_code) DO UPDATE  ← never creates duplicate vietmis row
  │
  ▼
upsertPatientFile() × N            ← files, vietmis_patient_id FK populated via UPDATE WHERE IS NULL
```

Prescription import sequence:

```
CrawlerPrescriptionListRow + CrawlerPrescriptionDetail
  │
  ▼
upsertVietmisPrescription(listRow, detail)
  ├─ merges list + detail (detail diagnosis is authoritative)
  └─ ON CONFLICT (prescription_code) DO UPDATE
  │
  ▼
upsertPrescriptionMedicines(prescriptionCode, medicines)
  └─ DELETE + re-insert pattern (unchanged)
```

---

## Schema Changes

### Add `patient_code` to `clients`

```sql
-- schema.sql: add column to clients table definition
patient_code  TEXT  UNIQUE  NOT NULL  DEFAULT ''

-- migration for existing DB (add after CREATE TABLE block):
ALTER TABLE clients ADD COLUMN IF NOT EXISTS patient_code TEXT UNIQUE;
```

### TypeScript types (`shared/schema.ts`)

```typescript
// Client and ClientInsert both gain:
patient_code: string   // "BN260225002"

// ClientInsert upsert key changes from id to patient_code:
// INSERT INTO clients (..., patient_code) VALUES (...)
// ON CONFLICT (patient_code) DO UPDATE SET ...
// RETURNING id
```

### Shared utils (`shared/vietmis-utils.ts`) — new file

Move out of both `migrate-patients.ts` and `db-sync/clients.ts` (currently duplicated):

```typescript
export function parseBirthYear(raw: string | null): number | null
export function mapGender(raw: string | null): "male" | "female" | "unknown"
```

---

## `upsertClientFromProfile()` — core function

Lives in `db-sync/upsert-patients.ts`.

```typescript
async function upsertClientFromProfile(
  profile: CrawlerPatientProfile,
  opts?: { latestPrescCode?: string; nextAppointmentUnix?: number }
): Promise<string> {  // returns UUID
  const birthYear = parseBirthYear(profile.ageBirthRaw);
  const gender = mapGender(profile.genderRaw);

  const result = await query(
    `INSERT INTO clients
       (id, patient_code, full_name, birth_year, gender,
        phone_normalized, address, job, tags, agent_notes,
        latest_prescription_code, next_appointment)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'{}',NULL,$9,$10)
     ON CONFLICT (patient_code) DO UPDATE SET
       full_name            = EXCLUDED.full_name,
       birth_year           = EXCLUDED.birth_year,
       gender               = EXCLUDED.gender,
       phone_normalized     = EXCLUDED.phone_normalized,
       address              = EXCLUDED.address,
       job                  = EXCLUDED.job,
       latest_prescription_code = COALESCE(EXCLUDED.latest_prescription_code, clients.latest_prescription_code),
       next_appointment     = COALESCE(EXCLUDED.next_appointment, clients.next_appointment),
       updated_at           = NOW()
       -- tags and agent_notes are NEVER touched here
     RETURNING id`,
    [uuidv7(), profile.patientCode, profile.name, birthYear, gender,
     profile.phoneNormalized, profile.address, profile.job,
     opts?.latestPrescCode ?? null, opts?.nextAppointmentUnix ? new Date(opts.nextAppointmentUnix * 1000) : null]
  );
  return result.rows[0].id as string;
}
```

**Guarantee:** `ON CONFLICT (patient_code)` means a second call for the same patient always returns the existing UUID. No duplicate clients rows ever created.

---

## Prescription Query Helpers

New file: `shared/db/query-patients.ts`

```typescript
// Get latest prescription for a client UUID
getLatestPrescriptionForClient(clientId: string): Promise<VietmisPrescription | null>
  // SELECT vp.* FROM vietmis_prescriptions vp
  // JOIN clients c ON vp.patient_code = c.patient_code
  // WHERE c.id = $1
  // ORDER BY vp.created_at_unix DESC NULLS LAST LIMIT 1

// Get all medicines for a prescription
getPrescriptionMedicines(prescriptionCode: string): Promise<VietmisPrescriptionMedicine[]>
  // SELECT * FROM vietmis_prescription_medicines
  // WHERE prescription_code = $1 ORDER BY sort_order

// Get full exam history for a client
getClientExamHistory(clientId: string): Promise<VietmisPrescription[]>
  // SELECT vp.* FROM vietmis_prescriptions vp
  // JOIN clients c ON vp.patient_code = c.patient_code
  // WHERE c.id = $1 ORDER BY vp.created_at_unix DESC

// Composite: client + latest prescription + medicines
getClientFullRecord(clientId: string): Promise<{
  client: Client;
  latestPrescription: VietmisPrescription | null;
  medicines: VietmisPrescriptionMedicine[];
  examHistory: VietmisPrescription[];
}>
```

---

## Test Structure

### Seed data (existing `db/seed/`)
Already has 8 test clients with UUIDs, linked vietmis_patients, prescriptions, medicines, and workflows. Crawler tests do NOT use seed — they run against live vietmis.vn via `integration/` runners.

### New query test runner: `shared/db/__tests__/run-patient-query-test.ts`

```typescript
// 1. Load seed data
await truncateSeedData();
await insertSeedData();

// 2. Query by UUID
const record = await getClientFullRecord(CLIENT_IDS.P01);

// 3. Assert against expected constants (compile-safe via TypeScript types)
// 4. Print full record to console for visual inspection
```

### Expected constants: `shared/db/__tests__/patient-query.expected.ts`

```typescript
import type { Client, VietmisPrescription, VietmisPrescriptionMedicine } from "../../../shared/schema";

export const EXPECTED_P01: {
  client: Partial<Client>;
  latestPrescriptionCode: string;
  medicineCount: number;
  examCount: number;
} = {
  client: {
    full_name: "Nguyễn Văn An",
    birth_year: 1949,
    gender: "female",
    patient_code: "BN990101001",
  },
  latestPrescriptionCode: "DT990101002",
  medicineCount: 6,
  examCount: 2,
};
```

### What crawler tests do NOT do
- Do NOT use seed DB
- Do NOT mock vietmis HTML (they run against live vietmis.vn)
- These stay in `vietmis-crawler/integration/` as before

### Existing integration/ runners that import from deleted files
After `migrate-patients.ts` and `migrate-prescriptions.ts` are deleted, the following integration runners need their imports updated to point at `db-sync/import.ts` instead:
- `integration/run-db-refresh-test.ts`
- `integration/run-migration-test.ts`
- `integration/run-patient-report.ts`

---

## What Is TODO (out of scope for this refactor)

- **Scheduler jobs** — `cron-sync-patients`, `cron-poll-new-patients`, `cron-post-exam-check` — marked TODO, not changed
- **Patient workflows service** — depends on Zalo integration, not touched
- **Zalo integration** — after DB structure is stable and tests pass
- **DB seed for workflows** — seed data already has workflow rows; workflow tests come later
- **`db-sync/clients.ts::syncClientsFromVietmis()`** — kept as recovery tool, not called by import pipeline

---

## File Change Summary

| File | Action |
|---|---|
| `schema.sql` | Add `patient_code TEXT UNIQUE` to clients; add ALTER TABLE |
| `shared/schema.ts` | Add `patient_code` to `Client`, `ClientInsert` |
| `shared/vietmis-utils.ts` | NEW — `parseBirthYear()`, `mapGender()` (moved from two files) |
| `shared/db/query-patients.ts` | NEW — query helpers for app reads |
| `shared/db/__tests__/run-patient-query-test.ts` | NEW — test runner |
| `shared/db/__tests__/patient-query.expected.ts` | NEW — expected constants |
| `db-sync/upsert-patients.ts` | NEW — `upsertClientFromProfile()`, `upsertVietmisPatient()`, `upsertPatientFile()` |
| `db-sync/upsert-prescriptions.ts` | NEW — `upsertVietmisPrescription()`, `upsertPrescriptionMedicines()` |
| `db-sync/minio.ts` | NEW — moved from `vietmis-crawler/minio-client.ts` |
| `db-sync/import.ts` | NEW — orchestration pipeline (browser → scrape → upsert) |
| `db-sync/clients.ts` | KEEP — `syncClientsFromVietmis()` for recovery; remove `parseBirthYear`/`mapGender` |
| `vietmis-crawler/patient-detail.ts` | TRIM — remove `crawlerPatientDetail()` (Excel writer) |
| `vietmis-crawler/prescriptions.ts` | TRIM — remove `crawlerScrapePrescritions()` (Excel writer) |
| `vietmis-crawler/prescription-detail.ts` | TRIM — remove `crawlerPrescriptionDetail()` (Excel writer) |
| `vietmis-crawler/activities.ts` | TRIM — remove `crawlerSnapshotActivities()` |
| `vietmis-crawler/migrate-patients.ts` | DELETE — all upserts move to `db-sync/upsert-patients.ts` |
| `vietmis-crawler/migrate-prescriptions.ts` | DELETE — all upserts move to `db-sync/upsert-prescriptions.ts` |
| `vietmis-crawler/refresh-patients.ts` | TRIM — keep `collectRefreshRows()`, `sortByCreatedDateDesc()`, `codeToDate()`, `dateToBnPrefix()` (pure scraping); delete `upsertPatient()`, `upsertPatientFile()`, `refreshOne()`, `crawlerRefreshPatientsForDays()`, `crawlerRefreshPatients()` |
| `vietmis-crawler/minio-client.ts` | DELETE (moved to db-sync/minio.ts) |
| `vietmis-crawler/index.ts` | UPDATE — remove actions: `migrate-patients`, `migrate-prescriptions`, `refresh-patients`, `scrape-patient-details`, `scrape-prescriptions` (these move to db-sync CLI or integration runners) |
| `vietmis-crawler/integration/` | KEEP all — update imports after source files are deleted/trimmed |
