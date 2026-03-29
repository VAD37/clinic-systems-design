# Crawler Service — Agent Instructions

Playwright-based scraper for `clinic.vietmis.vn` — a paid Vietnamese clinic SaaS.
Runs as a standalone CLI process. Does **not** share runtime code with the backend service.

**Up:** [AGENTS.md](../../../../AGENTS.md) · [README.md](../../../../README.md)
**Siblings:** [zalo/AGENTS.md](../zalo/AGENTS.md) · [cron/AGENTS.md](../cron/AGENTS.md)
**Shared contracts:** [shared/schema.ts](../../../shared/schema.ts) · [shared/config.ts](../../../shared/config.ts) · [shared/logger.ts](../../../shared/logger.ts) · [shared/runner.ts](../../../shared/runner.ts)

---

## ID format — BN / DT codes

Patient codes (`BN...`) and prescription codes (`DT...`) share the same structure:

```
BN + YYMMDD(6 digits) + sequential(3+ digits)
DT + YYMMDD(6 digits) + sequential(3+ digits)
```

Examples: `BN260225002`, `DT260225004`

The sequential suffix is **currently 3 digits** (001–999 per day), giving **9 digits total** after the prefix. It will grow to 4 digits (1000+) or more when a single day exceeds 999 registrations.

**Regex rule:** always use `\d{9,}` or `\d+` — never hardcode `\d{9}`.

```typescript
// Correct — flexible
/^BN\d{9,}$/   // 9 or more digits after BN
/^DT\d{9,}$/

// Wrong — breaks when sequential part exceeds 999
/^BN\d{9}$/    // ← do not use
```

---

## Test scratch space — BN260225002 / DT260225004

**`BN260225002` is the designated test patient for all integration and DB unit tests.**
**`DT260225004` is the designated test prescription (linked to `BN260225002`).**

- Safe to insert, overwrite, update, and delete at any time
- Use `BN260225002` / `DT260225004` as default targets before running on live data
- Data on the site: test name `"Test tên ()!@"`, 1 exam, 4 attached files, no real PII
- DB tests that use these codes clean up after themselves (DELETE at end of each test run)
- Prescription 40-bulk tests do NOT clean up — rows stay for inspection in NocoDB
- Never use real patient/prescription codes as primary test targets — smoke-test only

---

## File map

### Core infrastructure

| File | Purpose |
|---|---|
| [index.ts](index.ts) | CLI entry point — parses `--action=`, dispatches to action modules |
| [browser.ts](browser.ts) | Playwright `Browser` + `BrowserContext` singleton (headless or headed) |
| [auth.ts](auth.ts) | Session restore from cookie file → fallback login → cookie persistence |

### Reusable utilities (no Playwright dependency)

| File | Purpose |
|---|---|
| [parse-utils.ts](parse-utils.ts) | **Pure functions:** date parsing, phone normalization, gender/age, string sanitization |
| [page-helpers.ts](page-helpers.ts) | ASP.NET `ucDMDataManager2` controls: pagination, page-size dropdown, date filter |
| [intercept.ts](intercept.ts) | XHR/fetch response capture — waits for a URL pattern during a trigger action |
| [xlsx-writer.ts](xlsx-writer.ts) | Writes `exports/{name}.xlsx` with a Data sheet + Metadata sheet |
| [minio-client.ts](minio-client.ts) | MinIO S3-compatible upload singleton — upload files, buffers, check existence |

### Data scrapers

| File | Purpose |
|---|---|
| [patient-detail.ts](patient-detail.ts) | Scrape `/patient/{BN...}` — profile header, exam history, image download, attachments |
| [prescriptions.ts](prescriptions.ts) | Scrape Đơn thuốc list pages → Excel export |
| [prescription-detail.ts](prescription-detail.ts) | Scrape `/presc/{DT...}` — line items, drugs, diagnosis |
| [activities.ts](activities.ts) | Snapshot dashboard activity feed (new-patient detection) |

### Migration pipeline

| File | Purpose |
|---|---|
| [migrate-patients.ts](migrate-patients.ts) | Full pipeline: scrape → MinIO upload → Postgres upsert (parallel batches) |
| [refresh-patients.ts](refresh-patients.ts) | Incremental sync: detect new patients + re-check recent N days |
| [migrate-prescriptions.ts](migrate-prescriptions.ts) | Prescription pipeline: list + detail scrape → upsert `vietmis_prescriptions` + `vietmis_prescription_medicines` |

### Discovery tools (run once, not in production)

| File | Purpose |
|---|---|
| [scout.ts](scout.ts) | Explore site nav structure and link map |
| [probe.ts](probe.ts) | Deep endpoint discovery — form targets, POST actions |
| [xhr-map.ts](xhr-map.ts) | Automated XHR/API endpoint discovery via network interception |

### Debug tools

| File | Purpose |
|---|---|
| [debug.ts](debug.ts) | Headed browser with live XHR log — for human-assisted exploration |
| [debug-inspect.ts](debug-inspect.ts) | Save screenshot + full HTML + network JSON for any page path |

### Integration tests

| File | Purpose |
|---|---|
| [integration/patient-detail.expected.ts](integration/patient-detail.expected.ts) | Typed expected values for patient scraper assertions |
| [integration/prescription-detail.expected.ts](integration/prescription-detail.expected.ts) | Typed expected values for prescription scraper assertions |
| [integration/pagination.expected.ts](integration/pagination.expected.ts) | Expected pagination row counts |
| [integration/run-patient-test.ts](integration/run-patient-test.ts) | Login + scrape + assert patient fields |
| [integration/run-prescription-test.ts](integration/run-prescription-test.ts) | Scrape + assert DT260225004 fields; write to DB + verify + cleanup |
| [integration/run-prescription-40-test.ts](integration/run-prescription-40-test.ts) | Migrate 40 prescriptions list+detail → DB; assert counts (no cleanup) |
| [integration/run-pagination-test.ts](integration/run-pagination-test.ts) | Paginate list + count rows |
| [integration/run-paginate-40-test.ts](integration/run-paginate-40-test.ts) | Smoke test: 40 items across 2 pages without changing page size |
| [integration/run-migration-test.ts](integration/run-migration-test.ts) | Migrate 40 patients → MinIO + Postgres (end-to-end) |
| [integration/run-infra-test.ts](integration/run-infra-test.ts) | Assert DB + MinIO are reachable |
| [integration/run-sort-test.ts](integration/run-sort-test.ts) | Assert patient list sortable by create date, logs date columns |
| [integration/run-fields-log-test.ts](integration/run-fields-log-test.ts) | Log `createdDateRaw` + `lastExamDateRaw` for BN260225002, no DB |
| [integration/run-db-refresh-test.ts](integration/run-db-refresh-test.ts) | DB upsert test: insert → update → COALESCE null-keep → cleanup BN260225002 |
| [integration/BN260225002.html](integration/BN260225002.html) | Saved HTML fixture — patient detail page |
| [integration/DT260225004.html](integration/DT260225004.html) | Saved HTML fixture — prescription detail page |

---

## File details

### [index.ts](index.ts) — CLI dispatch

Entry point only. Parses `--action=` flag, looks up function in the action map, calls it. No business logic here.

| Action flag | Module |
|---|---|
| `debug` | [debug.ts](debug.ts) |
| `snapshot-activities` | [activities.ts](activities.ts) |
| `scout` / `probe` / `xhr-map` | [scout.ts](scout.ts) / [probe.ts](probe.ts) / [xhr-map.ts](xhr-map.ts) |
| `scrape-patient-details` / `debug-patient-details` | [patient-detail.ts](patient-detail.ts) |
| `scrape-prescriptions` | [prescriptions.ts](prescriptions.ts) |
| `scrape-presc-details` / `debug-presc-details` | [prescription-detail.ts](prescription-detail.ts) |
| `debug-inspect` / `snapshot-page` | [debug-inspect.ts](debug-inspect.ts) |
| `migrate-patients` | [migrate-patients.ts](migrate-patients.ts) |
| `refresh-patients` | [refresh-patients.ts](refresh-patients.ts) |
| `migrate-prescriptions` | [migrate-prescriptions.ts](migrate-prescriptions.ts) |

### [browser.ts](browser.ts) — Browser singleton

`getBrowserContext()` creates one `Browser` + `BrowserContext` per process. All scrapers use this.
Configured for RPi5 (`--no-sandbox`). Always call `closeBrowser()` at the end of every action.

### [auth.ts](auth.ts) — Session management

1. Reads cookies from `backend/.vietmis-session.json` (path from [shared/config.ts](../../../shared/config.ts))
2. If session is invalid (no `#mmenu_profile_link`) → fills login form → saves fresh cookies
3. Returns a logged-in `Page` ready for navigation

### [parse-utils.ts](parse-utils.ts) — Pure parsing helpers

Stateless. No imports except built-ins. **Every function must have a unit test.**

| Function | Input | Output |
|---|---|---|
| `parseViDateToUnix(raw)` | `"DD/MM/YYYY HH:mm"` | unix seconds or `null` |
| `normalizePhone(raw)` | `"0900000000"` | `"+84900000000"` or `null` |
| `parseGenderAge(raw)` | `"(Nam - 45)"` | `{ genderRaw, age }` |
| `parseGender(raw)` | `"Nam"` / `"Nữ"` | `"male"` / `"female"` / `null` |
| `parseUint(raw)` | `"42"` | `42` or `null` |
| `sanitizeName(raw)` | raw string | stripped of null bytes + control chars, max 200 chars |
| `sanitizeText(raw)` | raw string | like above but preserves newlines, max 2000 chars |

### [page-helpers.ts](page-helpers.ts) — WebForms pagination

All list pages share the `ucDMDataManager2` ASP.NET control.

| Function | Purpose |
|---|---|
| `setMaxPageSize(page)` | Sets page-size dropdown to max (200) |
| `getPageCount(page)` | Reads total page count from pager UI |
| `goToPage(page, n)` | Navigates to page N |
| `extractTableRows(page)` | Returns all `<tr>` cell text arrays |
| `extractTableHeaders(page)` | Returns column header names |
| `clearDateRange(page)` | Clears date-from/date-to filter |

### [minio-client.ts](minio-client.ts) — Object storage

Singleton MinIO client. Config from [shared/config.ts](../../../shared/config.ts).

Object key conventions:
- Patient profile image: `patients/{BN...}/profile.jpg`
- Patient attached files: `patients/{BN...}/files/{02d}-{safeTitle}.{ext}`

### [patient-detail.ts](patient-detail.ts) — Patient scraper

Exported functions (used by CLI action and by [migrate-patients.ts](migrate-patients.ts)):

| Export | Returns | Notes |
|---|---|---|
| `collectPatientListRows(page, opts)` | `PatientListRow[]` | All BN codes from list pages |
| `collectBnCodes(page, opts)` | `string[]` | Code-only shorthand |
| `scrapePatientProfile(page, bnCode)` | `PatientProfile` | Full profile: header + exams + image URL + file list |
| `sanitizeProfile(profile)` | `PatientProfile` | Applies [parse-utils.ts](parse-utils.ts) to all text fields |
| `downloadImage(page, profile)` | `void` | Downloads to `exports/images/{BN...}.jpg` |
| `downloadAttachedFile(page, file, destDir)` | `void` | Downloads one attachment |

`PatientProfile` and `PatientListRow` are internal crawler types — defined locally, not in [shared/schema.ts](../../../shared/schema.ts).
The DB insert type `VietmisPatientInsert` lives in [shared/schema.ts](../../../shared/schema.ts).

### [migrate-patients.ts](migrate-patients.ts) — Migration pipeline

Per patient:
1. Collect BN codes via [patient-detail.ts](patient-detail.ts) `collectPatientListRows()`
2. Split into `--batch-size` chunks (default 5), run `Promise.allSettled` per chunk
3. Scrape → sanitize → upload image+files to MinIO → upsert `vietmis_patients` + `vietmis_patient_files` via [db/client.ts](../../../db/client.ts)
4. One failure never aborts the batch

### [refresh-patients.ts](refresh-patients.ts) — Incremental sync

1. Queries `MAX(patient_code)` from Postgres
2. Opens patient list sorted by create date descending
3. Stops early when all rows predate DB max and the refresh window
4. New patients → full scrape + upload; recent patients → scrape + upsert only (skips re-upload if already in MinIO)

### [migrate-prescriptions.ts](migrate-prescriptions.ts) — Prescription pipeline

Per prescription:
1. `collectPrescListRows(page, limit)` — page-by-page with early stop; validates patient code in TypeScript (`/^BN\d{9,}$/`); skips rows with missing or ambiguous patient codes
2. `scrapePrescDetailTyped(page, dtCode)` — scrapes `/presc/{DT...}` for reason, diagnosis, medicines
3. `upsertPrescription(listRow, detail)` — merges both sources into `vietmis_prescriptions`
   - `diagnosis`: detail page is authoritative; falls back to list page value
   - `patient_code`, dates, doctor: from list page
   - `reason_for_visit`: detail page only
4. `upsertPrescriptionMedicines(code, medicines)` — delete + re-insert to `vietmis_prescription_medicines` (sort_order 0-based)

**Architecture rule:** `page.evaluate()` browser code only extracts raw data — no validation, no filtering. All format checks and business logic run in TypeScript after extraction.

---

## Data flow

```
vietmis.vn
  │
  ├─ browser.ts          getBrowserContext()
  ├─ auth.ts             getLoggedInPage()
  ├─ page-helpers.ts     pagination / page-size
  │
  ├─ patient-detail.ts   scrapePatientProfile() → PatientProfile  [internal type]
  │    └─ parse-utils.ts sanitizeProfile()
  │
  ├─ migrate-patients.ts toDbInsert() → VietmisPatientInsert  [shared/schema.ts]
  │    ├─ minio-client.ts   uploadFile() / uploadBuffer()
  │    └─ db/client.ts      upsertPatient() → Postgres
  │
  └─ xlsx-writer.ts      writeXlsx() → exports/*.xlsx  (testing/validation only)
```

---

## Testing

### Level 1 — Unit tests (vitest, no infra)

Targets: [parse-utils.ts](parse-utils.ts) and any `toDbInsert()` transform function.

Setup: `npm install -D vitest` + add `"test": "vitest run"` to [package.json](../../../../backend/package.json).
Test files: `__tests__/{module}.test.ts` next to the source file.

Rule: write the test **before** writing or changing the function.

```typescript
import { describe, it, expect } from "vitest";
import { normalizePhone } from "../parse-utils";

describe("normalizePhone", () => {
  it("converts 0x format to E.164", () => {
    expect(normalizePhone("0900000000")).toBe("+84900000000");
  });
  it("returns null for invalid input", () => {
    expect(normalizePhone("123")).toBeNull();
  });
});
```

### Level 2 — Integration tests (requires live infra)

Files: `integration/run-*.ts` + `integration/*.expected.ts`

- `.expected.ts` files use `Partial<T>` typed against [shared/schema.ts](../../../shared/schema.ts) — compile error if a field is renamed
- Test runner prints `PASS ✓` / `FAIL ✗` per field; exits 1 on any failure

```bash
cd backend
npm run test:infra                      # DB + MinIO reachable
npm run test:crawler:fields             # log createdDateRaw + lastExamDateRaw for BN260225002 (no DB)
npm run test:crawler:sort               # patient list sort by Ngày tạo
npm run test:crawler:pagination         # pagination counts
npm run test:db:refresh                 # DB upsert COALESCE behavior for BN260225002
npm run migrate:test:40                 # 40 patients end-to-end
npm run test:crawler:prescription       # scrape + DB write for DT260225004 (cleans up)
npm run test:crawler:prescriptions:40   # 40 prescriptions → DB (keeps rows)
```

### Test coverage matrix

| Target | Level | Test file | Default patient |
|---|---|---|---|
| `parseViDateToUnix` | Unit | `__tests__/parse-utils.test.ts` _(create)_ | n/a |
| `normalizePhone` | Unit | `__tests__/parse-utils.test.ts` _(create)_ | n/a |
| `sanitizeName` / `sanitizeText` | Unit | `__tests__/parse-utils.test.ts` _(create)_ | n/a |
| `toDbInsert()` transforms | Unit | `__tests__/migrate-patients.test.ts` _(create)_ | n/a |
| `createdDateRaw` + `lastExamDateRaw` from list | Integration (log only) | [integration/run-fields-log-test.ts](integration/run-fields-log-test.ts) | BN260225002 |
| List sort by `Ngày tạo` | Integration (log only) | [integration/run-sort-test.ts](integration/run-sort-test.ts) | first 3 rows |
| `upsertPatient()` COALESCE behavior | Integration (DB) | [integration/run-db-refresh-test.ts](integration/run-db-refresh-test.ts) | BN260225002 |
| `scrapePatientProfile()` | Integration (browser) | [integration/run-patient-test.ts](integration/run-patient-test.ts) | BN260225002 |
| Full migrate pipeline | Integration (DB + MinIO) | [integration/run-migration-test.ts](integration/run-migration-test.ts) | BN260225002 |
| Pagination + list collect | Integration (browser) | [integration/run-pagination-test.ts](integration/run-pagination-test.ts) | first N rows |
| DB + MinIO reachable | Integration (infra) | [integration/run-infra-test.ts](integration/run-infra-test.ts) | n/a |
| `scrapePrescDetailTyped()` + `upsertPrescription()` | Integration (DB) | [integration/run-prescription-test.ts](integration/run-prescription-test.ts) | DT260225004 |
| Prescription bulk migrate (list+detail→DB) | Integration (DB) | [integration/run-prescription-40-test.ts](integration/run-prescription-40-test.ts) | first 40 DT codes |

---

## CLI reference

```bash
# From backend/
npm run crawler -- --action=debug
npm run crawler -- --action=scrape-patient-details [--codes=BN990000005] [--limit=N]
npm run crawler -- --action=debug-patient-details --codes=BN990000005
npm run crawler -- --action=scrape-presc-details --codes=DT260323001
npm run crawler -- --action=scrape-prescriptions [--limit=N]
npm run crawler -- --action=migrate-patients [--limit=N] [--batch-size=N] [--cleanup]
npm run crawler -- --action=refresh-patients [--days=N] [--dry-run]
npm run crawler -- --action=migrate-prescriptions [--limit=N]
npm run crawler -- --action=debug-inspect [--path=/_a1_...]
```

---

## Zalo message rules — data freshness

These rules apply to any code that prepares or sends Zalo messages based on patient/prescription data.

**30-minute safety window:**
Nurses may update prescription notes, diagnosis, or medicines for up to 30 minutes after an examination.
Never send Zalo messages based on data written less than 30 minutes ago. Use `last_synced_at` or `created_at_unix` to check age before scheduling a message.

**Primary source — always Playwright:**
Before preparing any outbound Zalo message (single or batch), re-scrape the patient via:
```bash
make report-patient BN=BN...        # live Playwright scrape — profile + all prescriptions
```
or call `scrapePatientProfile()` + `scrapePrescDetailTyped()` programmatically.
This guarantees the freshest diagnosis, medicines, and doctor notes.

**DB is fallback only:**
`vietmis_patients` / `vietmis_prescriptions` are cached copies. Use them when:
- The crawler service is unavailable
- Building a preview / dry-run
- Quick lookup (phone, name) where stale data is acceptable

Never use DB data as the sole source for a real outbound Zalo message.

**Batch send pattern:**
1. Collect patient codes for the batch
2. For each: re-run Playwright scrape (above)
3. Check `created_at_unix` of each prescription — skip if < 30 min old
4. Send only after freshness check passes

---

## Report commands

```bash
# From backend/ — or use make shortcuts
npm run report:patient -- --patient=BN260225002   # Playwright live scrape
npm run report:db                                  # DB read all (default limit 50)
npm run report:db -- --patient=BN260225002        # DB read single patient
npm run report:db -- --limit=10                   # DB read first 10 patients
```

Make shortcuts:
```bash
make report-patient BN=BN260225002    # live Playwright
make report-db                         # all patients from DB
make report-db BN=BN260225002         # single patient from DB
```

---

## Adding a new scraper — checklist

1. Define crawler type in [shared/schema.ts](../../../shared/schema.ts) with `Crawler` prefix
2. Define DB insert type in [shared/schema.ts](../../../shared/schema.ts)
3. Write unit tests for any pure transform functions
4. Write scraper in new `{name}.ts` file
5. Add [integration/run-{name}-test.ts](integration/) + [integration/{name}.expected.ts](integration/)
6. Register action in [index.ts](index.ts)
7. Add `npm run` script to [package.json](../../../../backend/package.json) and `make` target to [Makefile](../../../../Makefile)
