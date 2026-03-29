# Crawler / DB Separation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Separate vietmis-crawler (pure HTML → TypeScript types) from db-sync (all DB writes), enforce clients-first import order, and add query helpers + tests.

**Architecture:** vietmis-crawler exports only scraping functions with zero side effects. db-sync calls those functions then writes to DB in guaranteed order: `clients` upserted first via `ON CONFLICT (patient_code)`, then `vietmis_patients` with `client_id` already populated. Query helpers in `shared/db/` serve app reads without touching vietmis tables directly.

**Tech Stack:** TypeScript, pg (plain SQL — no ORM), Playwright, MinIO SDK, tsx (no vitest — all tests are run-*.ts console scripts)

**Spec:** `docs/superpowers/specs/2026-03-29-crawler-db-separation-design.md`

---

## File Map

| Action | File |
|---|---|
| MODIFY | `backend/src/db/schema.sql` |
| MODIFY | `backend/src/shared/schema.ts` |
| MODIFY | `backend/src/db/seed/data.ts` |
| MODIFY | `backend/src/db/seed/runner.ts` |
| CREATE | `backend/src/shared/vietmis-utils.ts` |
| CREATE | `backend/src/shared/__tests__/run-vietmis-utils-test.ts` |
| CREATE | `backend/src/services/db-sync/minio.ts` |
| DELETE | `backend/src/services/vietmis-crawler/minio-client.ts` |
| CREATE | `backend/src/services/db-sync/upsert-patients.ts` |
| CREATE | `backend/src/services/db-sync/upsert-prescriptions.ts` |
| CREATE | `backend/src/services/db-sync/import.ts` |
| MODIFY | `backend/src/services/db-sync/clients.ts` |
| DELETE | `backend/src/services/vietmis-crawler/migrate-patients.ts` |
| DELETE | `backend/src/services/vietmis-crawler/migrate-prescriptions.ts` |
| TRIM   | `backend/src/services/vietmis-crawler/refresh-patients.ts` |
| TRIM   | `backend/src/services/vietmis-crawler/activities.ts` |
| TRIM   | `backend/src/services/vietmis-crawler/patient-detail.ts` |
| TRIM   | `backend/src/services/vietmis-crawler/prescriptions.ts` |
| TRIM   | `backend/src/services/vietmis-crawler/prescription-detail.ts` |
| MODIFY | `backend/src/services/vietmis-crawler/index.ts` |
| MODIFY | `backend/src/services/scheduler/activities.ts` |
| MODIFY | `backend/src/services/vietmis-crawler/integration/run-db-refresh-test.ts` |
| MODIFY | `backend/src/services/vietmis-crawler/integration/run-migration-test.ts` |
| MODIFY | `backend/src/services/vietmis-crawler/integration/run-patient-report.ts` |
| CREATE | `backend/src/shared/db/query-patients.ts` |
| CREATE | `backend/src/shared/db/__tests__/patient-query.expected.ts` |
| CREATE | `backend/src/shared/db/__tests__/run-patient-query-test.ts` |
| MODIFY | `backend/package.json` |

---

## Task 1: Add `patient_code` to schema + types + seed

**Files:**
- Modify: `backend/src/db/schema.sql`
- Modify: `backend/src/shared/schema.ts`
- Modify: `backend/src/db/seed/data.ts`
- Modify: `backend/src/db/seed/runner.ts`

- [ ] **Step 1: Add `patient_code` column to `schema.sql`**

In `schema.sql`, inside the `CREATE TABLE IF NOT EXISTS clients` block (after `id` line, before `zalo_contact_id`), add:

```sql
  patient_code             TEXT         UNIQUE,                    -- "BN260225002" — links to vietmis world
```

Then after the `ALTER TABLE clients DROP COLUMN IF EXISTS vietmis_patient_id;` line, add:

```sql
-- Add patient_code to clients (links to vietmis_patients.patient_code for direct queries)
ALTER TABLE clients ADD COLUMN IF NOT EXISTS patient_code TEXT UNIQUE;
```

- [ ] **Step 2: Add `patient_code` to `Client` type in `schema.ts`**

In `backend/src/shared/schema.ts`, locate the `Client` type (around line 328). Add `patient_code` as the second field (after `id`):

```typescript
export type Client = {
  id:                       string;          // UUIDv7 — generated in app code
  patient_code:             string | null;   // "BN260225002" — links to vietmis_patients
  zalo_contact_id:          number | null;
  // ... rest unchanged
};
```

`ClientInsert` is `Omit<Client, "created_at" | "updated_at">` — it automatically includes `patient_code`. No change needed there.

- [ ] **Step 3: Add `patient_code` to each entry in `seed/data.ts`**

The `CLIENTS` array `satisfies ClientInsert[]` will fail to compile until every entry has `patient_code`. Add after each `id` field:

```typescript
// P01
{
  id:           CLIENT_IDS.P01,
  patient_code: "BN990101001",
  // ... rest unchanged
},
// P02
{
  id:           CLIENT_IDS.P02,
  patient_code: "BN990101002",
  // ... rest unchanged
},
// P03 → patient_code: "BN990101003"
// P04 → patient_code: "BN990101004"
// P05 → patient_code: "BN990101005"
// P06 → patient_code: "BN990101006"
// P07 → patient_code: "BN990101007"
// P08 → patient_code: "BN990101008"
```

- [ ] **Step 4: Update `insertClients()` in `seed/runner.ts`**

Read `seed/runner.ts`. Find the `insertClients()` function. Add `patient_code` to the INSERT column list and `$N` parameter. Example — if current INSERT is:

```typescript
await query(
  `INSERT INTO clients (id, zalo_contact_id, full_name, ...) VALUES ($1,$2,$3,...)`,
  [c.id, c.zalo_contact_id, c.full_name, ...]
);
```

Add `patient_code` after `id`:

```typescript
await query(
  `INSERT INTO clients (id, patient_code, zalo_contact_id, full_name, birth_year, gender,
     phone_normalized, address, job, profile_image_url, latest_prescription_code,
     next_appointment, tags, agent_notes)
   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
  [c.id, c.patient_code, c.zalo_contact_id, c.full_name, c.birth_year, c.gender,
   c.phone_normalized, c.address, c.job, c.profile_image_url, c.latest_prescription_code,
   c.next_appointment, c.tags, c.agent_notes]
);
```

- [ ] **Step 5: Apply schema and run seed**

```bash
cd backend
npm run db:init
npm run db:init:test
npm run db:seed:test
```

Expected: no SQL errors, seed completes with "8 clients inserted" (or similar)

- [ ] **Step 6: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: zero errors (seed data and schema types now agree)

- [ ] **Step 7: Commit**

```bash
git add backend/src/db/schema.sql backend/src/shared/schema.ts \
        backend/src/db/seed/data.ts backend/src/db/seed/runner.ts
git commit -m "feat(schema): add patient_code to clients table — upsert key for import pipeline"
```

---

## Task 2: Create `shared/vietmis-utils.ts` + test

**Files:**
- Create: `backend/src/shared/vietmis-utils.ts`
- Create: `backend/src/shared/__tests__/run-vietmis-utils-test.ts`
- Modify: `backend/package.json`

- [ ] **Step 1: Create `shared/vietmis-utils.ts`**

```typescript
/**
 * vietmis-utils.ts — Pure transform helpers for vietmis raw data.
 * No DB, no I/O. Shared by db-sync and any caller that normalises vietmis values.
 */

/** Extract 4-digit birth year from age strings like "1996 (30T)" or "1949 (77T)". */
export function parseBirthYear(raw: string | null): number | null {
  if (!raw) return null;
  const m = raw.match(/\b(\d{4})\b/);
  return m ? parseInt(m[1], 10) : null;
}

/** Map Vietnamese gender strings to app enum. */
export function mapGender(raw: string | null): "male" | "female" | "unknown" {
  if (!raw) return "unknown";
  const lower = raw.toLowerCase();
  if (lower === "nam") return "male";
  if (lower === "nữ" || lower === "nu") return "female";
  return "unknown";
}
```

- [ ] **Step 2: Create `shared/__tests__/run-vietmis-utils-test.ts`**

```typescript
/**
 * run-vietmis-utils-test.ts — Console-only unit tests for vietmis-utils.
 * Run: npm run test:utils
 */
import { parseBirthYear, mapGender } from "../vietmis-utils";

let passed = 0;
let failed = 0;

function assert(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    failed++;
  }
}

console.log("\nparseBirthYear");
assert("1996 (30T)", parseBirthYear("1996 (30T)"), 1996);
assert("1949 (77T)", parseBirthYear("1949 (77T)"), 1949);
assert("null input", parseBirthYear(null), null);
assert("empty string", parseBirthYear(""), null);
assert("no year", parseBirthYear("(30T)"), null);

console.log("\nmapGender");
assert("Nam → male", mapGender("Nam"), "male");
assert("Nữ → female", mapGender("Nữ"), "female");
assert("nu → female", mapGender("nu"), "female");
assert("null → unknown", mapGender(null), "unknown");
assert("other → unknown", mapGender("other"), "unknown");

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
```

- [ ] **Step 3: Add npm script to `package.json`**

Add to `scripts`:
```json
"test:utils": "tsx src/shared/__tests__/run-vietmis-utils-test.ts",
```

- [ ] **Step 4: Run test**

```bash
cd backend && npm run test:utils
```

Expected:
```
parseBirthYear
  ✓ 1996 (30T)
  ✓ 1949 (77T)
  ✓ null input
  ✓ empty string
  ✓ no year

mapGender
  ✓ Nam → male
  ✓ Nữ → female
  ✓ nu → female
  ✓ null → unknown
  ✓ other → unknown

10 passed, 0 failed
```

- [ ] **Step 5: Commit**

```bash
git add backend/src/shared/vietmis-utils.ts \
        backend/src/shared/__tests__/run-vietmis-utils-test.ts \
        backend/package.json
git commit -m "feat(shared): add vietmis-utils with parseBirthYear + mapGender + tests"
```

---

## Task 3: Move `minio-client.ts` → `db-sync/minio.ts`

**Files:**
- Create: `backend/src/services/db-sync/minio.ts`
- Delete: `backend/src/services/vietmis-crawler/minio-client.ts`

- [ ] **Step 1: Copy minio-client.ts to db-sync/minio.ts**

Copy the full content of `vietmis-crawler/minio-client.ts` to `db-sync/minio.ts`. Change only the `SVC` constant at the top:

```typescript
const SVC = "db-sync/minio";   // was "minio-client"
```

All exports (`getMinioClient`, `ensureBucket`, `uploadFile`, `uploadBuffer`, `deleteObject`, `objectExists`, `contentTypeForExt`, `safeObjectKeyPart`) remain identical.

- [ ] **Step 2: Delete original**

```bash
git rm backend/src/services/vietmis-crawler/minio-client.ts
```

- [ ] **Step 3: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: errors only from files that still import from the old path (will be fixed in later tasks). If there are errors only in `migrate-patients.ts` and `migrate-prescriptions.ts` — those are being deleted in Task 8, so this is acceptable. Zero errors in all other files.

- [ ] **Step 4: Commit**

```bash
git add backend/src/services/db-sync/minio.ts
git commit -m "refactor(minio): move minio-client from crawler to db-sync/minio"
```

---

## Task 4: Create `db-sync/upsert-patients.ts`

**Files:**
- Create: `backend/src/services/db-sync/upsert-patients.ts`

- [ ] **Step 1: Create the file**

```typescript
/**
 * upsert-patients.ts — DB write operations for patient data.
 *
 * Import order guarantee:
 *   1. upsertClientFromProfile()  → clients row first (ON CONFLICT patient_code)
 *   2. upsertVietmisPatient()     → vietmis_patients with client_id already set
 *   3. upsertPatientFile() × N    → files, FK populated via UPDATE WHERE IS NULL
 *
 * tags and agent_notes are NEVER touched here. They are managed by workflows/zalo.
 */

import { v7 as uuidv7 } from "uuid";
import { query } from "../../db/client";
import { parseBirthYear, mapGender } from "../../shared/vietmis-utils";
import type {
  CrawlerPatientProfile,
  VietmisPatientFileInsert,
} from "../../shared/schema";

// ── Clients ────────────────────────────────────────────────────────────────────

/**
 * Create or update the clients row for this patient.
 * Uses ON CONFLICT (patient_code) — safe to call multiple times, always returns the same UUID.
 * NEVER overwrites tags or agent_notes.
 * Returns the client UUID.
 */
export async function upsertClientFromProfile(
  profile: CrawlerPatientProfile,
  opts: { latestPrescCode?: string | null; nextAppointmentUnix?: number | null } = {},
): Promise<string> {
  const birthYear = parseBirthYear(profile.ageBirthRaw);
  const gender    = mapGender(profile.genderRaw);
  const nextAppt  = opts.nextAppointmentUnix
    ? new Date(opts.nextAppointmentUnix * 1000)
    : null;

  const result = await query(
    `INSERT INTO clients
       (id, patient_code, full_name, birth_year, gender,
        phone_normalized, address, job, profile_image_url,
        latest_prescription_code, next_appointment, tags, agent_notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9,$10,'{}',NULL)
     ON CONFLICT (patient_code) DO UPDATE SET
       full_name                = EXCLUDED.full_name,
       birth_year               = EXCLUDED.birth_year,
       gender                   = EXCLUDED.gender,
       phone_normalized         = EXCLUDED.phone_normalized,
       address                  = EXCLUDED.address,
       job                      = EXCLUDED.job,
       latest_prescription_code = COALESCE(EXCLUDED.latest_prescription_code,
                                           clients.latest_prescription_code),
       next_appointment         = COALESCE(EXCLUDED.next_appointment,
                                           clients.next_appointment),
       updated_at               = NOW()
     RETURNING id`,
    [
      uuidv7(),
      profile.patientCode,
      profile.name,
      birthYear,
      gender,
      profile.phoneNormalized,
      profile.address ?? null,
      profile.job ?? null,
      opts.latestPrescCode ?? null,
      nextAppt,
    ],
  );
  return result.rows[0].id as string;
}

// ── Vietmis Patients ───────────────────────────────────────────────────────────

/**
 * Upsert raw patient data into vietmis_patients.
 * client_id is passed in (never null) — upsertClientFromProfile() must be called first.
 * Returns the vietmis_patients.id (BIGINT) for FK population in files/prescriptions.
 */
export async function upsertVietmisPatient(
  profile: CrawlerPatientProfile,
  clientId: string,
  imageUrl: string | null,
  minioKey: string | null,
): Promise<number> {
  const gender = mapGender(profile.genderRaw);
  const result = await query(
    `INSERT INTO vietmis_patients
       (patient_code, client_id, full_name, age_birth_raw, gender_raw, gender,
        phone_raw, phone_normalized, address, job, notes,
        image_url, image_minio_key, created_date_raw, last_exam_date_raw,
        raw_data, first_synced_at, last_synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW(),NOW())
     ON CONFLICT (patient_code) DO UPDATE SET
       client_id        = COALESCE(vietmis_patients.client_id, EXCLUDED.client_id),
       full_name        = EXCLUDED.full_name,
       age_birth_raw    = EXCLUDED.age_birth_raw,
       gender_raw       = EXCLUDED.gender_raw,
       gender           = EXCLUDED.gender,
       phone_raw        = EXCLUDED.phone_raw,
       phone_normalized = EXCLUDED.phone_normalized,
       address          = EXCLUDED.address,
       job              = EXCLUDED.job,
       notes            = EXCLUDED.notes,
       image_url        = COALESCE(EXCLUDED.image_url, vietmis_patients.image_url),
       image_minio_key  = COALESCE(EXCLUDED.image_minio_key, vietmis_patients.image_minio_key),
       created_date_raw = EXCLUDED.created_date_raw,
       last_exam_date_raw = EXCLUDED.last_exam_date_raw,
       raw_data         = EXCLUDED.raw_data,
       last_synced_at   = NOW()
     RETURNING id`,
    [
      profile.patientCode,
      clientId,
      profile.name,
      profile.ageBirthRaw,
      profile.genderRaw,
      gender,
      profile.phoneRaw,
      profile.phoneNormalized,
      profile.address ?? null,
      profile.job ?? null,
      profile.notes ?? null,
      imageUrl,
      minioKey,
      profile.createdDateRaw ?? null,
      profile.lastExamDateRaw ?? null,
      profile as unknown,
    ],
  );
  return result.rows[0].id as number;
}

// ── Patient Files ──────────────────────────────────────────────────────────────

/** Upsert one patient file row. Populates vietmis_patient_id FK via UPDATE WHERE IS NULL. */
export async function upsertPatientFile(f: VietmisPatientFileInsert): Promise<void> {
  await query(
    `INSERT INTO vietmis_patient_files
       (patient_code, file_date_raw, title, file_group, note, file_type,
        minio_key, file_url, upload_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (patient_code, title, file_date_raw) DO UPDATE SET
       minio_key     = COALESCE(EXCLUDED.minio_key, vietmis_patient_files.minio_key),
       file_url      = COALESCE(EXCLUDED.file_url, vietmis_patient_files.file_url),
       upload_status = EXCLUDED.upload_status,
       last_synced_at = NOW()`,
    [
      f.patient_code, f.file_date_raw, f.title, f.file_group,
      f.note, f.file_type, f.minio_key, f.file_url, f.upload_status,
    ],
  );
  // Populate FK (idempotent: only fills NULL rows)
  await query(
    `UPDATE vietmis_patient_files pf
        SET vietmis_patient_id = vp.id
       FROM vietmis_patients vp
      WHERE pf.patient_code = vp.patient_code
        AND pf.vietmis_patient_id IS NULL`,
    [],
  );
}
```

- [ ] **Step 2: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: zero new errors from `upsert-patients.ts`

- [ ] **Step 3: Commit**

```bash
git add backend/src/services/db-sync/upsert-patients.ts
git commit -m "feat(db-sync): add upsert-patients — upsertClientFromProfile + upsertVietmisPatient"
```

---

## Task 5: Create `db-sync/upsert-prescriptions.ts`

**Files:**
- Create: `backend/src/services/db-sync/upsert-prescriptions.ts`

- [ ] **Step 1: Create the file**

```typescript
/**
 * upsert-prescriptions.ts — DB write operations for prescription + medicine data.
 *
 * Two prescription upsert paths:
 *   - upsertVietmisPrescription(listRow, detail) — full upsert (migration)
 *   - upsertVietmisPrescriptionRow(minimal)      — light upsert (activity poller, no detail scrape)
 * Both populate the vietmis_patient_id FK via UPDATE WHERE IS NULL.
 */

import { query } from "../../db/client";
import type {
  CrawlerPrescriptionListRow,
  CrawlerPrescriptionDetail,
  CrawlerMedicineItem,
  VietmisPrescriptionInsert,
} from "../../shared/schema";

// ── Prescriptions ──────────────────────────────────────────────────────────────

/** Full upsert — merges list row + detail page. Detail page diagnosis is authoritative. */
export async function upsertVietmisPrescription(
  listRow: CrawlerPrescriptionListRow,
  detail: CrawlerPrescriptionDetail,
): Promise<void> {
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, row_id, reason_for_visit, diagnosis,
        next_exam_date_raw, next_exam_date, doctor_name, created_date_raw,
        created_at_unix, raw_data, first_synced_at, last_synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,
       CASE WHEN $6 IS NULL THEN NULL
            ELSE to_timestamp(0) END,
       $7,$8,$9,$10,NOW(),NOW())
     ON CONFLICT (prescription_code) DO UPDATE SET
       reason_for_visit = COALESCE(EXCLUDED.reason_for_visit, vietmis_prescriptions.reason_for_visit),
       diagnosis        = COALESCE(EXCLUDED.diagnosis, vietmis_prescriptions.diagnosis),
       next_exam_date_raw = COALESCE(EXCLUDED.next_exam_date_raw, vietmis_prescriptions.next_exam_date_raw),
       doctor_name      = COALESCE(EXCLUDED.doctor_name, vietmis_prescriptions.doctor_name),
       raw_data         = EXCLUDED.raw_data,
       last_synced_at   = NOW()`,
    [
      listRow.prescriptionCode,
      listRow.patient.patientCode,
      listRow.rowId ?? null,
      detail.reasonForVisit ?? null,
      detail.diagnosis ?? listRow.diagnosis ?? null,
      listRow.revisitDateRaw ?? null,
      listRow.doctorName ?? null,
      listRow.createdDateRaw ?? null,
      listRow.createdAtUnix ?? null,
      { listRow, detail } as unknown,
    ],
  );
  // Populate vietmis_patient_id FK (idempotent)
  await query(
    `UPDATE vietmis_prescriptions pr
        SET vietmis_patient_id = vp.id
       FROM vietmis_patients vp
      WHERE pr.patient_code = vp.patient_code
        AND pr.vietmis_patient_id IS NULL`,
    [],
  );
}

/**
 * Light upsert for the activity poller — only has activity-feed data, no detail scrape.
 * Used by scheduler/activities.ts. Preserves existing reason_for_visit if already scraped.
 */
export async function upsertVietmisPrescriptionRow(p: VietmisPrescriptionInsert): Promise<void> {
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, row_id, reason_for_visit, diagnosis,
        next_exam_date_raw, next_exam_date, doctor_name, created_date_raw,
        created_at_unix, raw_data, first_synced_at, last_synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW())
     ON CONFLICT (prescription_code) DO UPDATE SET
       diagnosis      = COALESCE(EXCLUDED.diagnosis, vietmis_prescriptions.diagnosis),
       doctor_name    = COALESCE(EXCLUDED.doctor_name, vietmis_prescriptions.doctor_name),
       raw_data       = EXCLUDED.raw_data,
       last_synced_at = NOW()`,
    [
      p.prescription_code, p.patient_code, p.row_id ?? null,
      p.reason_for_visit ?? null, p.diagnosis ?? null,
      p.next_exam_date_raw ?? null, p.next_exam_date ?? null,
      p.doctor_name ?? null, p.created_date_raw ?? null,
      p.created_at_unix ?? null, p.raw_data ?? null,
    ],
  );
  await query(
    `UPDATE vietmis_prescriptions pr
        SET vietmis_patient_id = vp.id
       FROM vietmis_patients vp
      WHERE pr.patient_code = vp.patient_code
        AND pr.vietmis_patient_id IS NULL`,
    [],
  );
}

// ── Medicines ──────────────────────────────────────────────────────────────────

/** Delete + re-insert all medicines for a prescription. Populates vietmis_prescription_id FK. */
export async function upsertPrescriptionMedicines(
  prescriptionCode: string,
  medicines: CrawlerMedicineItem[],
): Promise<void> {
  await query(
    `DELETE FROM vietmis_prescription_medicines WHERE prescription_code = $1`,
    [prescriptionCode],
  );
  for (let i = 0; i < medicines.length; i++) {
    const m = medicines[i];
    await query(
      `INSERT INTO vietmis_prescription_medicines
         (prescription_code, sort_order, medicine_id_raw, medicine_id, name, quantity, unit, usage)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (prescription_code, sort_order) DO UPDATE SET
         medicine_id_raw = EXCLUDED.medicine_id_raw,
         medicine_id     = EXCLUDED.medicine_id,
         name            = EXCLUDED.name,
         quantity        = EXCLUDED.quantity,
         unit            = EXCLUDED.unit,
         usage           = EXCLUDED.usage`,
      [prescriptionCode, i, m.medicineIdRaw, m.medicineId ?? null,
       m.name, m.quantity ?? null, m.unit ?? null, m.usage ?? null],
    );
  }
  // Populate vietmis_prescription_id FK (idempotent)
  await query(
    `UPDATE vietmis_prescription_medicines pm
        SET vietmis_prescription_id = pr.id
       FROM vietmis_prescriptions pr
      WHERE pm.prescription_code = pr.prescription_code
        AND pm.vietmis_prescription_id IS NULL`,
    [],
  );
}
```

- [ ] **Step 2: Update `scheduler/activities.ts` import**

Read `backend/src/services/scheduler/activities.ts`. Find the import of `upsertPrescriptionRow` (currently from `vietmis-crawler/migrate-prescriptions.ts`). Replace with:

```typescript
import { upsertVietmisPrescriptionRow } from "../db-sync/upsert-prescriptions";
```

Then rename all calls from `upsertPrescriptionRow(...)` to `upsertVietmisPrescriptionRow(...)`.

- [ ] **Step 3: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: zero new errors from `upsert-prescriptions.ts` and `scheduler/activities.ts`

- [ ] **Step 4: Commit**

```bash
git add backend/src/services/db-sync/upsert-prescriptions.ts \
        backend/src/services/scheduler/activities.ts
git commit -m "feat(db-sync): add upsert-prescriptions; fix scheduler import"
```

---

## Task 6: Create `db-sync/import.ts` — orchestration pipeline

**Files:**
- Create: `backend/src/services/db-sync/import.ts`

- [ ] **Step 1: Create `import.ts`**

```typescript
/**
 * import.ts — Orchestrates the full import pipeline: browser → scrape → upsert.
 *
 * This is the ONLY place that calls both crawler scraping functions and db-sync upserts together.
 * Crawler code (patient-detail, prescriptions, etc.) has zero DB imports.
 * DB-sync code (upsert-*) has zero Playwright imports.
 * This file is the wiring layer between them.
 */

import type { Page, BrowserContext } from "playwright";
import { logger } from "../../shared/logger";
import { scrapePatientProfile, sanitizeProfile, collectBnCodes } from "../vietmis-crawler/patient-detail";
import { extractPrescriptionListRows } from "../vietmis-crawler/prescriptions";
import { scrapePrescDetailTyped } from "../vietmis-crawler/prescription-detail";
import { collectRefreshRows, sortByCreatedDateDesc } from "../vietmis-crawler/refresh-patients";
import { uploadBuffer, uploadFile, ensureBucket, safeObjectKeyPart, contentTypeForExt } from "./minio";
import { upsertClientFromProfile, upsertVietmisPatient, upsertPatientFile } from "./upsert-patients";
import { upsertVietmisPrescription, upsertPrescriptionMedicines } from "./upsert-prescriptions";
import { downloadImage, downloadAttachedFile } from "../vietmis-crawler/patient-detail";
import { config } from "../../shared/config";

const SVC = "db-sync/import";

export type ImportSummary = {
  total: number;
  passed: number;
  failed: number;
  errors: Array<{ code: string; error: string }>;
};

// ── Patient import ─────────────────────────────────────────────────────────────

/** Import a single patient: scrape → upsert clients first → upsert vietmis raw. */
export async function importOnePatient(
  page: Page,
  context: BrowserContext,
  patientCode: string,
): Promise<void> {
  // 1. Scrape + sanitize
  const raw       = await scrapePatientProfile(page, patientCode);
  const profile   = sanitizeProfile(raw);

  // 2. Upload image to MinIO (before any DB write — failure is non-fatal)
  let imageUrl: string | null = null;
  let minioKey: string | null = null;
  if (profile.imageUrl) {
    try {
      await ensureBucket();
      const key = `patients/${patientCode}/profile.jpg`;
      const buf = await downloadImage(context, profile.imageUrl, patientCode);
      if (buf) {
        imageUrl = await uploadBuffer(buf, key, "image/jpeg");
        minioKey = key;
      }
    } catch (err) {
      logger.warn(SVC, `Image upload failed for ${patientCode}: ${String(err)}`);
    }
  }

  // 3. Upsert clients FIRST — get UUID
  const clientId = await upsertClientFromProfile(profile);

  // 4. Upsert vietmis_patients with client_id already set
  await upsertVietmisPatient(profile, clientId, imageUrl, minioKey);

  // 5. Process attached files (non-fatal per file)
  for (let i = 0; i < profile.attachedFiles.length; i++) {
    const file = profile.attachedFiles[i];
    try {
      const ext     = file.fileType ?? "bin";
      const safe    = safeObjectKeyPart(file.title ?? `file_${i}`);
      const key     = `patients/${patientCode}/files/${String(i + 1).padStart(2, "0")}-${safe}.${ext}`;
      const localPath = await downloadAttachedFile(context, file, patientCode, i, config.cache.dir);
      if (localPath) {
        const url = await uploadFile(localPath, key, contentTypeForExt(ext));
        await upsertPatientFile({
          patient_code: patientCode,
          file_date_raw: file.date ?? null,
          title: file.title ?? null,
          file_group: file.group ?? null,
          note: file.note ?? null,
          file_type: ext,
          minio_key: key,
          file_url: url,
          upload_status: "uploaded",
          first_synced_at: new Date(),
          last_synced_at: new Date(),
        });
      }
    } catch (err) {
      logger.warn(SVC, `File upload failed for ${patientCode}[${i}]: ${String(err)}`);
      await upsertPatientFile({
        patient_code: patientCode,
        file_date_raw: file.date ?? null,
        title: file.title ?? null,
        file_group: file.group ?? null,
        note: file.note ?? null,
        file_type: file.fileType ?? null,
        minio_key: null,
        file_url: null,
        upload_status: "failed",
        first_synced_at: new Date(),
        last_synced_at: new Date(),
      });
    }
  }
}

/** Import multiple patients. Returns summary stats. */
export async function importPatients(
  page: Page,
  context: BrowserContext,
  codes: string[],
): Promise<ImportSummary> {
  const summary: ImportSummary = { total: codes.length, passed: 0, failed: 0, errors: [] };
  for (const code of codes) {
    try {
      await importOnePatient(page, context, code);
      summary.passed++;
      logger.info(SVC, `✓ ${code}`);
    } catch (err) {
      summary.failed++;
      summary.errors.push({ code, error: String(err) });
      logger.error(SVC, `✗ ${code}`, err instanceof Error ? err : new Error(String(err)));
    }
  }
  return summary;
}

// ── Prescription import ────────────────────────────────────────────────────────

/** Import prescriptions from the list page (scrape list + detail → upsert). */
export async function importPrescriptions(
  page: Page,
  limit: number | "all",
): Promise<ImportSummary> {
  const listRows = await extractPrescriptionListRows(page);
  const rows     = limit === "all" ? listRows : listRows.slice(0, limit);
  const summary: ImportSummary = { total: rows.length, passed: 0, failed: 0, errors: [] };

  for (const listRow of rows) {
    const code = listRow.prescriptionCode;
    try {
      const detail = await scrapePrescDetailTyped(page, code);
      await upsertVietmisPrescription(listRow, detail);
      await upsertPrescriptionMedicines(code, detail.medicines);
      summary.passed++;
      logger.info(SVC, `✓ ${code}`);
    } catch (err) {
      summary.failed++;
      summary.errors.push({ code, error: String(err) });
      logger.error(SVC, `✗ ${code}`, err instanceof Error ? err : new Error(String(err)));
    }
  }
  return summary;
}

// ── Refresh (incremental) ──────────────────────────────────────────────────────

/** Refresh recent patients (last N days) — upserts clients + vietmis for new/changed rows. */
export async function refreshPatients(
  page: Page,
  context: BrowserContext,
  days: number,
): Promise<ImportSummary> {
  await sortByCreatedDateDesc(page);
  const rows = await collectRefreshRows(page, days);
  return importPatients(page, context, rows.map(r => r.code));
}
```

- [ ] **Step 2: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: errors only about `downloadImage` and `downloadAttachedFile` imports — check `patient-detail.ts` exports these functions. If not exported, add `export` keyword to them in `patient-detail.ts` (read the file first to confirm).

- [ ] **Step 3: Commit**

```bash
git add backend/src/services/db-sync/import.ts
git commit -m "feat(db-sync): add import.ts orchestration pipeline"
```

---

## Task 7: Clean up `db-sync/clients.ts`

**Files:**
- Modify: `backend/src/services/db-sync/clients.ts`

- [ ] **Step 1: Replace duplicated utils with shared import**

Read `backend/src/services/db-sync/clients.ts`. Find the `parseBirthYear` and `mapGender` function definitions (lines ~27-40). Delete both function bodies and replace them with an import:

```typescript
import { parseBirthYear, mapGender } from "../../shared/vietmis-utils";
```

- [ ] **Step 2: Update `syncOnePatient` to use `ON CONFLICT (patient_code)`**

The current `syncOnePatient` checks `p.client_id` to decide INSERT vs UPDATE. Replace with the single upsert path (patient_code is now the stable key):

```typescript
async function syncOnePatient(
  p: VietmisPatient,
  latestPrescCode: string | null,
  nextAppointmentUnix: number | null,
): Promise<void> {
  const birthYear = parseBirthYear(p.age_birth_raw);
  const gender    = mapGender(p.gender_raw);
  const nextAppt  = nextAppointmentUnix ? new Date(nextAppointmentUnix * 1000) : null;

  const result = await query(
    `INSERT INTO clients
       (id, patient_code, full_name, birth_year, gender,
        phone_normalized, address, job,
        latest_prescription_code, next_appointment, tags, agent_notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'{}',NULL)
     ON CONFLICT (patient_code) DO UPDATE SET
       full_name                = EXCLUDED.full_name,
       birth_year               = EXCLUDED.birth_year,
       gender                   = EXCLUDED.gender,
       phone_normalized         = EXCLUDED.phone_normalized,
       address                  = EXCLUDED.address,
       job                      = EXCLUDED.job,
       latest_prescription_code = COALESCE(EXCLUDED.latest_prescription_code,
                                           clients.latest_prescription_code),
       next_appointment         = COALESCE(EXCLUDED.next_appointment,
                                           clients.next_appointment),
       updated_at               = NOW()
     RETURNING id`,
    [
      uuidv7(), p.patient_code, p.full_name, birthYear, gender,
      p.phone_normalized, p.address, p.job,
      latestPrescCode, nextAppt,
    ],
  );
  const clientId = result.rows[0].id as string;

  // Link vietmis_patients.client_id if not yet set (idempotent)
  await query(
    `UPDATE vietmis_patients SET client_id = $1
      WHERE id = $2 AND client_id IS NULL`,
    [clientId, p.id],
  );
}
```

Make sure `uuidv7` is imported: `import { v7 as uuidv7 } from "uuid";`

- [ ] **Step 3: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: zero errors

- [ ] **Step 4: Commit**

```bash
git add backend/src/services/db-sync/clients.ts
git commit -m "refactor(db-sync): use shared vietmis-utils, upsert clients by patient_code"
```

---

## Task 8: Delete migrate files + fix remaining imports

**Files:**
- Delete: `backend/src/services/vietmis-crawler/migrate-patients.ts`
- Delete: `backend/src/services/vietmis-crawler/migrate-prescriptions.ts`

- [ ] **Step 1: Delete the files**

```bash
git rm backend/src/services/vietmis-crawler/migrate-patients.ts
git rm backend/src/services/vietmis-crawler/migrate-prescriptions.ts
```

- [ ] **Step 2: Type-check to find all broken imports**

```bash
cd backend && npx tsc --noEmit 2>&1 | grep "Cannot find module"
```

Note every file path printed. These are the files that still import from the deleted modules. They will be fixed in Tasks 9 and 11.

- [ ] **Step 3: Commit**

```bash
git commit -m "refactor(crawler): delete migrate-patients and migrate-prescriptions — logic moved to db-sync"
```

---

## Task 9: Trim crawler files (remove DB/export code)

**Files:**
- Trim: `backend/src/services/vietmis-crawler/refresh-patients.ts`
- Trim: `backend/src/services/vietmis-crawler/activities.ts`
- Trim: `backend/src/services/vietmis-crawler/patient-detail.ts`
- Trim: `backend/src/services/vietmis-crawler/prescriptions.ts`
- Trim: `backend/src/services/vietmis-crawler/prescription-detail.ts`

- [ ] **Step 1: Trim `refresh-patients.ts`**

Read the file. Delete these functions (they have DB/MinIO calls):
- `upsertPatient()` (lines ~191-226)
- `upsertPatientFile()` (lines ~228-243)
- `refreshOne()` — entire function (has MinIO + DB inside)
- `crawlerRefreshPatientsForDays()` — entire function (orchestrates DB)
- `crawlerRefreshPatients()` — entire CLI function

Keep these (pure scraping, no side effects):
- `codeToDate()`, `dateToBnPrefix()`
- `sortByCreatedDateDesc()`
- `collectRefreshRows()`

Remove any imports that were only used by the deleted functions (DB client, MinIO, migrate imports).

- [ ] **Step 2: Trim `activities.ts`**

Read the file. Delete `crawlerSnapshotActivities()` and its `runService` wrapper (this goes to integration/). Keep `fetchPrescriptionActivities()` — it is pure scraping.

Remove the `import { runService }` line if it was only used by `crawlerSnapshotActivities`.

- [ ] **Step 3: Trim `patient-detail.ts`**

Read the file. Delete `crawlerPatientDetail()` — the large CLI function that writes Excel (around line 731-845). It uses `exceljs` and `runService`. Keep everything else.

Make sure `scrapePatientProfile`, `sanitizeProfile`, `collectBnCodes`, `collectPatientListRows`, `downloadImage`, `downloadAttachedFile` are all exported (add `export` if missing).

- [ ] **Step 4: Trim `prescriptions.ts`**

Read the file. Delete `crawlerScrapePrescritions()` — the CLI function that writes Excel. Keep `extractPrescriptionListRows()` and `toExcelRow()`.

- [ ] **Step 5: Trim `prescription-detail.ts`**

Read the file. Delete `crawlerPrescriptionDetail()` — the CLI function that writes Excel. Keep `scrapePrescDetailTyped()`, `scrapePrescDetail()`, `flattenPrescDetail()`.

- [ ] **Step 6: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: errors only from `vietmis-crawler/index.ts` (still references deleted functions). Fix in next task.

- [ ] **Step 7: Commit**

```bash
git add backend/src/services/vietmis-crawler/
git commit -m "refactor(crawler): strip DB/MinIO/Excel code — crawler is now pure HTML scraper"
```

---

## Task 10: Update `vietmis-crawler/index.ts` + `package.json`

**Files:**
- Modify: `backend/src/services/vietmis-crawler/index.ts`
- Modify: `backend/package.json`

- [ ] **Step 1: Read `index.ts` and identify broken imports**

Read `backend/src/services/vietmis-crawler/index.ts`. Find all actions that import from deleted files:
- `migrate-patients` action → `crawlerMigratePatients` from migrate-patients.ts (deleted)
- `migrate-prescriptions` action → `crawlerMigratePrescriptions` from migrate-prescriptions.ts (deleted)
- `refresh-patients` action → `crawlerRefreshPatients` from refresh-patients.ts (trimmed)
- `scrape-patient-details` action → `crawlerPatientDetail` from patient-detail.ts (trimmed)
- `scrape-presc-details` or similar → from prescription-detail.ts (trimmed)

- [ ] **Step 2: Replace deleted imports with db-sync/import.ts**

Replace the broken imports with the new orchestrated functions. Keep the browser lifecycle in index.ts (login, page setup). The actions that involve DB now call `db-sync/import.ts`:

```typescript
import { importPatients, importPrescriptions, refreshPatients } from "../db-sync/import";
```

Update the action handlers to open a browser + call these functions. Example for `migrate-patients`:

```typescript
case "migrate-patients": {
  await runService("import-patients", async () => {
    const { newBrowser } = await import("./browser");
    const { login }      = await import("./auth");
    const limit          = parseInt(argv["limit"] ?? "0", 10) || undefined;
    const codes          = argv["codes"]?.split(",") ?? null;
    const { browser, context, page } = await newBrowser();
    await login(page);
    const allCodes = codes ?? await collectBnCodes(page, limit ?? 9999);
    const summary  = await importPatients(page, context, allCodes);
    await browser.close();
    console.log(`Done: ${summary.passed}/${summary.total} patients imported`);
  });
  break;
}
```

- [ ] **Step 3: Remove actions with no replacement (Excel exporters)**

Actions like `scrape-patient-details` (writes Excel only, no DB) — move to integration/ or remove from index.ts dispatcher. Add a comment:
```typescript
// scrape-patient-details → see integration/run-patient-report.ts
```

- [ ] **Step 4: Update `package.json` scripts**

Update broken scripts that pointed to deleted/trimmed actions. For example:
- `"migrate:patients"` still works (points to `--action=migrate-patients` which now calls `db-sync/import.ts`)
- `"refresh:patients"` still works (points to `--action=refresh-patients`)
- Remove or comment out scripts for scrape-only actions if they no longer exist in index.ts

Add a script for the new db-sync import entry:
```json
"import:patients": "tsx --env-file=../.env src/services/vietmis-crawler/index.ts --action=migrate-patients",
"import:prescriptions": "tsx --env-file=../.env src/services/vietmis-crawler/index.ts --action=migrate-prescriptions",
```

- [ ] **Step 5: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: zero errors

- [ ] **Step 6: Commit**

```bash
git add backend/src/services/vietmis-crawler/index.ts backend/package.json
git commit -m "refactor(crawler): update index.ts to call db-sync/import for all DB operations"
```

---

## Task 11: Update integration runners

**Files:**
- Modify: `backend/src/services/vietmis-crawler/integration/run-db-refresh-test.ts`
- Modify: `backend/src/services/vietmis-crawler/integration/run-migration-test.ts`
- Modify: `backend/src/services/vietmis-crawler/integration/run-patient-report.ts`

- [ ] **Step 1: Read each integration runner**

For each file, find imports from deleted/trimmed modules and update them:

**`run-db-refresh-test.ts`** — imports `crawlerRefreshPatientsForDays` from `refresh-patients.ts` (deleted). Replace with `refreshPatients` from `../../../db-sync/import`:

```typescript
import { refreshPatients } from "../../db-sync/import";
// ... update call site
const summary = await refreshPatients(page, context, days);
```

**`run-migration-test.ts`** — imports `crawlerMigratePatients` from `migrate-patients.ts` (deleted). Replace with `importPatients` from `../../db-sync/import`:

```typescript
import { importPatients } from "../../db-sync/import";
import { collectBnCodes } from "../patient-detail";
// ... update call site
const codes = await collectBnCodes(page, limit);
const summary = await importPatients(page, context, codes);
```

**`run-patient-report.ts`** — imports `crawlerPatientDetail` from `patient-detail.ts` (deleted Excel writer). This runner IS the Excel export. It needs to be rewritten to call the scraper directly and write Excel inline. Read the file first. If it's small, inline the Excel writing logic. If large, keep it but import `scrapePatientProfile`, `sanitizeProfile`, `collectBnCodes` directly and write Excel using exceljs.

- [ ] **Step 2: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: zero errors across entire project

- [ ] **Step 3: Run a quick smoke test**

```bash
cd backend && npm run test:transforms
```

Expected: PASS (this tests db-sync transforms, verifies the module loads correctly)

- [ ] **Step 4: Commit**

```bash
git add backend/src/services/vietmis-crawler/integration/
git commit -m "refactor(integration): update runners to import from db-sync/import"
```

---

## Task 12: `shared/db/query-patients.ts` + test runner

**Files:**
- Create: `backend/src/shared/db/query-patients.ts`
- Create: `backend/src/shared/db/__tests__/patient-query.expected.ts`
- Create: `backend/src/shared/db/__tests__/run-patient-query-test.ts`
- Modify: `backend/package.json`

- [ ] **Step 1: Create `shared/db/query-patients.ts`**

```typescript
/**
 * query-patients.ts — Read-only query helpers for patient + prescription data.
 * Used by workflows, zalo, and tests. Never writes to DB.
 */

import { query } from "../../db/client";
import type {
  Client,
  VietmisPrescription,
  VietmisPrescriptionMedicine,
} from "../schema";

export type ClientFullRecord = {
  client:             Client;
  latestPrescription: VietmisPrescription | null;
  medicines:          VietmisPrescriptionMedicine[];
  examHistory:        VietmisPrescription[];
};

/** Get the most recent prescription for a client UUID. */
export async function getLatestPrescriptionForClient(
  clientId: string,
): Promise<VietmisPrescription | null> {
  const res = await query(
    `SELECT vp.*
       FROM vietmis_prescriptions vp
       JOIN clients c ON vp.patient_code = c.patient_code
      WHERE c.id = $1
      ORDER BY vp.created_at_unix DESC NULLS LAST
      LIMIT 1`,
    [clientId],
  );
  return (res.rows[0] as VietmisPrescription) ?? null;
}

/** Get all medicines for a prescription, ordered by sort_order. */
export async function getPrescriptionMedicines(
  prescriptionCode: string,
): Promise<VietmisPrescriptionMedicine[]> {
  const res = await query(
    `SELECT * FROM vietmis_prescription_medicines
      WHERE prescription_code = $1
      ORDER BY sort_order`,
    [prescriptionCode],
  );
  return res.rows as VietmisPrescriptionMedicine[];
}

/** Get full exam history (all prescriptions) for a client, newest first. */
export async function getClientExamHistory(
  clientId: string,
): Promise<VietmisPrescription[]> {
  const res = await query(
    `SELECT vp.*
       FROM vietmis_prescriptions vp
       JOIN clients c ON vp.patient_code = c.patient_code
      WHERE c.id = $1
      ORDER BY vp.created_at_unix DESC NULLS LAST`,
    [clientId],
  );
  return res.rows as VietmisPrescription[];
}

/** Composite: client row + latest prescription + medicines + full exam history. */
export async function getClientFullRecord(clientId: string): Promise<ClientFullRecord> {
  const clientRes = await query(
    `SELECT * FROM clients WHERE id = $1`,
    [clientId],
  );
  const client = clientRes.rows[0] as Client;

  const [latestPrescription, examHistory] = await Promise.all([
    getLatestPrescriptionForClient(clientId),
    getClientExamHistory(clientId),
  ]);

  const medicines = latestPrescription
    ? await getPrescriptionMedicines(latestPrescription.prescription_code)
    : [];

  return { client, latestPrescription, medicines, examHistory };
}
```

- [ ] **Step 2: Create `patient-query.expected.ts`**

```typescript
/**
 * patient-query.expected.ts — Expected query outputs for seed data patients.
 * Typed against DB types — compile error if a field is renamed.
 */

import type { Client, VietmisPrescription, VietmisPrescriptionMedicine } from "../../../shared/schema";
import { CLIENT_IDS } from "../../../db/seed/data";

export const CLIENT_ID_P01 = CLIENT_IDS.P01;
export const CLIENT_ID_P03 = CLIENT_IDS.P03;
export const CLIENT_ID_P05 = CLIENT_IDS.P05;

export const EXPECTED_P01: {
  client:                  Partial<Client>;
  latestPrescriptionCode:  string;
  medicineCount:           number;
  examCount:               number;
} = {
  client: {
    full_name:    "Nguyễn Văn An",
    patient_code: "BN990101001",
    birth_year:   1949,
    gender:       "female",
    phone_normalized: "+84900000000",
  },
  latestPrescriptionCode: "DT990101002",
  medicineCount: 6,
  examCount: 2,   // P01 has 2 prescriptions in seed
};

export const EXPECTED_P03: {
  client: Partial<Client>;
  latestPrescriptionCode: string;
} = {
  client: {
    full_name:        "Nguyễn Văn An",
    patient_code:     "BN990101003",
    gender:           "male",
    phone_normalized: null,
  },
  latestPrescriptionCode: "DT990101004",
};

export const EXPECTED_P05: {
  client:             Partial<Client>;
  latestPrescription: null;
  examCount:          0;
} = {
  client: {
    full_name:    "Nguyễn Văn An",
    patient_code: "BN990101005",
  },
  latestPrescription: null,
  examCount: 0,
};
```

- [ ] **Step 3: Create `run-patient-query-test.ts`**

```typescript
/**
 * run-patient-query-test.ts — Integration test for query-patients helpers.
 * Uses seed DB (clinic_test). Run: npm run test:patient:query
 *
 * Tests: seed → query by UUID → assert against expected constants → print full record.
 */

import { truncateSeedData, insertSeedData } from "../../../db/seed/runner";
import { pool } from "../../../db/client";
import {
  getClientFullRecord,
} from "../query-patients";
import { closePool } from "../../../db/client";
import {
  CLIENT_ID_P01, CLIENT_ID_P03, CLIENT_ID_P05,
  EXPECTED_P01, EXPECTED_P03, EXPECTED_P05,
} from "./patient-query.expected";

let passed = 0;
let failed = 0;

function assert(label: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}\n    expected: ${JSON.stringify(expected)}\n    got:      ${JSON.stringify(actual)}`);
    failed++;
  }
}

function assertPartial(label: string, actual: Record<string, unknown>, expected: Record<string, unknown>) {
  for (const [key, val] of Object.entries(expected)) {
    assert(`${label}.${key}`, actual[key], val);
  }
}

async function main() {
  console.log("\n── Seeding test DB ──────────────────────────────────");
  await truncateSeedData();
  await insertSeedData();
  console.log("Seed complete.\n");

  // ── P01: Nguyễn Văn An — 2 prescriptions, 6 medicines ────────────────────────
  console.log("── P01: getClientFullRecord ─────────────────────────");
  const r01 = await getClientFullRecord(CLIENT_ID_P01);

  assertPartial("client", r01.client as Record<string, unknown>, EXPECTED_P01.client as Record<string, unknown>);
  assert("latestPrescriptionCode", r01.latestPrescription?.prescription_code, EXPECTED_P01.latestPrescriptionCode);
  assert("medicineCount", r01.medicines.length, EXPECTED_P01.medicineCount);
  assert("examCount", r01.examHistory.length, EXPECTED_P01.examCount);

  console.log("\nFull record P01:");
  console.log("  client:", JSON.stringify(r01.client, null, 2));
  console.log("  latestPrescription:", JSON.stringify(r01.latestPrescription, null, 2));
  console.log("  medicines:", JSON.stringify(r01.medicines, null, 2));
  console.log("  examHistory codes:", r01.examHistory.map(p => p.prescription_code));

  // ── P03: Nguyễn Văn An — no phone ──────────────────────────────────────────────
  console.log("\n── P03: no phone patient ────────────────────────────");
  const r03 = await getClientFullRecord(CLIENT_ID_P03);
  assertPartial("client", r03.client as Record<string, unknown>, EXPECTED_P03.client as Record<string, unknown>);
  assert("latestPrescriptionCode", r03.latestPrescription?.prescription_code, EXPECTED_P03.latestPrescriptionCode);

  // ── P05: Nguyễn Văn An — no prescriptions ───────────────────────────────
  console.log("\n── P05: no prescriptions ────────────────────────────");
  const r05 = await getClientFullRecord(CLIENT_ID_P05);
  assertPartial("client", r05.client as Record<string, unknown>, EXPECTED_P05.client as Record<string, unknown>);
  assert("latestPrescription is null", r05.latestPrescription, null);
  assert("examHistory is empty", r05.examHistory.length, EXPECTED_P05.examCount);

  console.log(`\n── Results: ${passed} passed, ${failed} failed ─────────────────`);
  await closePool();
  if (failed > 0) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
```

- [ ] **Step 4: Add npm script**

In `package.json` scripts:
```json
"test:patient:query": "cross-env DB_NAME=clinic_test tsx --env-file=../.env src/shared/db/__tests__/run-patient-query-test.ts",
```

- [ ] **Step 5: Type-check**

```bash
cd backend && npx tsc --noEmit
```

Expected: zero errors

- [ ] **Step 6: Run the test**

```bash
cd backend && npm run test:patient:query
```

Expected output:
```
── Seeding test DB ──────────────────────────────────
Seed complete.

── P01: getClientFullRecord ─────────────────────────
  ✓ client.full_name
  ✓ client.patient_code
  ✓ client.birth_year
  ✓ client.gender
  ✓ client.phone_normalized
  ✓ latestPrescriptionCode
  ✓ medicineCount
  ✓ examCount
...
── Results: N passed, 0 failed ─────────────────
```

If `examCount` or `medicineCount` fails, check the seed data in `data.ts` to verify the actual counts and update the expected constants accordingly.

- [ ] **Step 7: Commit**

```bash
git add backend/src/shared/db/query-patients.ts \
        backend/src/shared/db/__tests__/patient-query.expected.ts \
        backend/src/shared/db/__tests__/run-patient-query-test.ts \
        backend/package.json
git commit -m "feat(db): add query-patients helpers + integration test with seed data"
```

---

## Final Verification

- [ ] Full type-check: `cd backend && npx tsc --noEmit` → zero errors
- [ ] Utils test: `npm run test:utils` → 10 passed, 0 failed
- [ ] Patient query test: `npm run test:patient:query` → all passed
- [ ] Transforms test: `npm run test:transforms` → all passed
- [ ] DB sync test: `npm run test:sync:db` → all passed
- [ ] No files in `vietmis-crawler/` import from `db/client` or `minio` (verify with grep)

```bash
grep -r "from.*db/client\|from.*minio" backend/src/services/vietmis-crawler/ --include="*.ts" \
  --exclude-dir=integration
```

Expected: zero matches (crawler is now free of DB/MinIO imports)
