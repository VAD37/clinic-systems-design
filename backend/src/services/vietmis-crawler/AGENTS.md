# Vietmis-Crawler Service — Agent Instructions

Pure Playwright scraper for `clinic.vietmis.vn` — a paid Vietnamese clinic SaaS.
Reads HTML pages and returns typed structs. **Zero DB or MinIO imports.**

For migration and refresh operations, see [crawler/AGENTS.md](../crawler/AGENTS.md).

**Up:** [AGENTS.md](../../../../AGENTS.md) · [README.md](../../../../README.md)
**Siblings:** [zalo/AGENTS.md](../zalo/AGENTS.md) · [scheduler/AGENTS.md](../scheduler/AGENTS.md)
**Shared contracts:** [shared/schema.ts](../../../shared/schema.ts) · [shared/config.ts](../../../shared/config.ts) · [shared/logger.ts](../../../shared/logger.ts) · [shared/runner.ts](../../../shared/runner.ts)

---

## ID format — BN / DT codes

Patient codes (`BN...`) and prescription codes (`DT...`) share the same structure:

```
BN + YYMMDD(6 digits) + sequential(3+ digits)
DT + YYMMDD(6 digits) + sequential(3+ digits)
```

Examples: `BN260225002`, `DT260225004`

The sequential suffix is **currently 3 digits** (001–999 per day), giving **9 digits minimum** after the prefix. The total digit count is **unbounded** — it will grow beyond 9 as the sequential part exceeds 999. Always treat the digit count as open-ended.

**Regex rule:** always use `\d{9,}` — never hardcode `\d{9}`.

```typescript
// Correct — 9 or more digits (handles growth beyond 999 sequential)
/^BN\d{9,}$/
/^DT\d{9,}$/

// Wrong — breaks when sequential part exceeds 999
/^BN\d{9}$/    // ← do not use, exactly-9 will reject DT codes with 10+ digits
/^DT\d{9}$/    // ← do not use
```

**Validation helpers** (use these instead of inline regex):
```typescript
import { isValidPrescriptionCode, isValidPatientCode } from "./parse-utils";
isValidPrescriptionCode("DT260225004")  // true
isValidPrescriptionCode("NGUYỄN VĂN A") // false — old vietmis records may have names as codes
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

### Incremental sync helpers

| File | Purpose |
|---|---|
| [refresh-patients.ts](refresh-patients.ts) | `collectRefreshRows(page, maxCode, cutoffPrefix)` — early-stop list scan returning new/recent patient codes. `dateToBnPrefix(date)` — date → BN prefix string. Pure scraping; no DB imports. |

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

Entry point only. Parses `--action=` flag, looks up function in the action map, calls it. No business logic here. **Debug and discovery actions only** — migration/refresh actions are in [crawler/index.ts](../crawler/index.ts).

| Action flag | Module |
|---|---|
| `debug` | [debug.ts](debug.ts) |
| `snapshot-activities` | [activities.ts](activities.ts) |
| `scout` / `probe` / `xhr-map` | [scout.ts](scout.ts) / [probe.ts](probe.ts) / [xhr-map.ts](xhr-map.ts) |
| `debug-patient-details` | [patient-detail.ts](patient-detail.ts) |
| `debug-presc-details` | [prescription-detail.ts](prescription-detail.ts) |
| `debug-inspect` / `snapshot-page` | [debug-inspect.ts](debug-inspect.ts) |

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

### [refresh-patients.ts](refresh-patients.ts) — Incremental sync helper

`collectRefreshRows(page, maxCode, cutoffPrefix)`:
- Opens patient list sorted by "Ngày tạo" descending
- Returns `PatientListRow[]` for patients with code > maxCode (new) or code >= cutoffPrefix (recent)
- Stops early when an entire page has no new or recent rows

`dateToBnPrefix(date)` — converts a Date to `BNYYMMDD` string for cutoff comparison.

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
  └─ (data returned to caller — no DB/MinIO here)

Orchestration is in crawler/ (separate service):
  crawler/single.ts  converts PatientProfile → CrawlerPatientProfile
                     calls db-sync/upsert-patients.ts
                     downloads files → db-sync/minio.ts
```

---

## Testing

### Level 1 — Unit tests (vitest, no infra)

Targets: [parse-utils.ts](parse-utils.ts) and any `toDbInsert()` transform function.

Setup: obsolete — vitest is already configured via named projects in [backend/vitest.config.ts](../../../../backend/vitest.config.ts). No per-service install or `test` script to add.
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
npm test                  # unit only (default)
npm run test:integration  # integration project (needs Postgres + MinIO reachable)
npm run test:workflows    # workflow state-machine project
npm run test:crawler      # crawler project (long timeout; needs browser)
npm run test:zalo         # zalo project
npm run test:all          # unit + integration + workflows + crawler
```

Projects are defined in [backend/vitest.config.ts](../../../../backend/vitest.config.ts). There are no per-scenario scripts (`test:infra`, `test:crawler:fields`, `migrate:test:40`, …) — those never existed.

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
# Debug / discovery (vietmis-crawler):
npm run crawler -- --action=debug
npm run crawler -- --action=debug-patient-details --codes=BN260225002
npm run crawler -- --action=debug-presc-details --codes=DT260225004
npm run crawler -- --action=debug-inspect [--path=/_a1_...]
npm run crawler -- --action=snapshot-activities

# Migration / refresh (crawler service — named shortcuts; append flags after `--`):
npm run migrate:patients -- --limit=N --codes=BN...   # --action=migrate-patients
npm run migrate:prescriptions                          # --action=migrate-prescriptions
npm run refresh:patients                               # --action=refresh-patients
npm run refresh:full                                   # --action=full-refresh
npm run crawler:http-bootstrap                         # --action=http-bootstrap (HTTP-only)
# Actions with no shortcut (e.g. integrity-check) — run crawler/index.ts directly:
npx tsx src/services/crawler/index.ts --action=integrity-check
```

There is no `npm run migrate` script. `npm run crawler` runs this service's `index.ts` (debug/discovery only) — it does **not** dispatch migrate/refresh actions; those live in [crawler/index.ts](../crawler/index.ts).

---

## Zalo message rules — data freshness

These rules apply to any code that prepares or sends Zalo messages based on patient/prescription data.

**30-minute safety window:**
Nurses may update prescription notes, diagnosis, or medicines for up to 30 minutes after an examination.
Never send Zalo messages based on data written less than 30 minutes ago. Use `last_synced_at` or `created_at_unix` to check age before scheduling a message.

**Primary source — always Playwright:**
Before preparing any outbound Zalo message (single or batch), re-scrape the patient via:
```bash
npm run report:patient -- --patient=BN...   # live Playwright scrape — profile + all prescriptions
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
# From backend/ (the Makefile is infra-only — no report make targets)
npm run report:patient -- --patient=BN260225002   # Playwright live scrape
npm run report:db                                  # DB read all (default limit 50)
npm run report:db -- --patient=BN260225002        # DB read single patient
npm run report:db -- --limit=10                   # DB read first 10 patients
```

---

## Adding a new scraper — checklist

1. Define crawler type in [shared/schema.ts](../../../shared/schema.ts) with `Crawler` prefix
2. Write scraper in new `{name}.ts` file — returns typed structs, no DB imports
3. Write unit tests for any pure transform functions
4. Add [integration/run-{name}-test.ts](integration/) + [integration/{name}.expected.ts](integration/)
5. Register debug action in [vietmis-crawler/index.ts](index.ts)
6. If sync to DB is needed, add upsert function in `db-sync/`, wire in `crawler/single.ts`
7. Add an `npm run` script to [package.json](../../../../backend/package.json) (the Makefile is infra-only — do not add app-level `make` targets)
