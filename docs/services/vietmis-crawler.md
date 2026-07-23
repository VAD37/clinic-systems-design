---
name: vietmis-crawler-service
description: Service contract for the pure Playwright scraper — reads clinic.vietmis.vn and returns typed structs with zero DB or MinIO imports.
---

# Vietmis-Crawler Service

> Status: CURRENT — verified 2026-07-21 (file map checked against `backend/src/services/vietmis-crawler/`; scraper internals not line-verified)

Pure Playwright scraper for `clinic.vietmis.vn` — a paid Vietnamese clinic SaaS.
Reads HTML pages and returns typed structs. **Zero DB or MinIO imports.**

For migration and refresh operations, see [docs/services/crawler.md](crawler.md).

**Shared contracts:** [backend/src/shared/schema.ts](../../backend/src/shared/schema.ts) · [backend/src/shared/config.ts](../../backend/src/shared/config.ts) · [backend/src/shared/logger.ts](../../backend/src/shared/logger.ts) · [backend/src/shared/runner.ts](../../backend/src/shared/runner.ts)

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
| `index.ts` | CLI entry point — parses `--action=`, dispatches to action modules |
| `browser.ts` | Playwright `Browser` + `BrowserContext` singleton (headless or headed) |
| `auth.ts` | Session restore from cookie file → fallback login → cookie persistence |

### Reusable utilities (no Playwright dependency)

| File | Purpose |
|---|---|
| `parse-utils.ts` | **Pure functions:** date parsing, phone normalization, gender/age, string sanitization |
| `page-helpers.ts` | ASP.NET `ucDMDataManager2` controls: pagination, page-size dropdown, date filter |
| `intercept.ts` | XHR/fetch response capture — waits for a URL pattern during a trigger action |
| `xlsx-writer.ts` | Writes `exports/{name}.xlsx` with a Data sheet + Metadata sheet |

### Data scrapers

| File | Purpose |
|---|---|
| `patient-detail.ts` | Scrape `/patient/{BN...}` — profile header, exam history, image download, attachments |
| `prescriptions.ts` | Scrape Đơn thuốc list pages → Excel export |
| `prescription-detail.ts` | Scrape `/presc/{DT...}` — line items, drugs, diagnosis |
| `activities.ts` | Snapshot dashboard activity feed (new-patient detection) |
| `medicines.ts` | Scrape the Thuốc - Vật tư (medicine catalog) list page |
| `medicine-detail.ts` | Scrape a single medicine's detail/edit form via GET |

### Incremental sync helpers

| File | Purpose |
|---|---|
| `refresh-patients.ts` | `collectRefreshRows(page, maxCode, cutoffPrefix)` — early-stop list scan returning new/recent patient codes. `dateToBnPrefix(date)` — date → BN prefix string. Pure scraping; no DB imports. |

### Discovery tools (run once, not in production)

| File | Purpose |
|---|---|
| `scout.ts` | Explore site nav structure and link map |
| `probe.ts` | Deep endpoint discovery — form targets, POST actions |
| `xhr-map.ts` | Automated XHR/API endpoint discovery via network interception |

### Debug tools

| File | Purpose |
|---|---|
| `debug.ts` | Headed browser with live XHR log — for human-assisted exploration |
| `debug-inspect.ts` | Save screenshot + full HTML + network JSON for any page path |

### Integration tests

| File | Purpose |
|---|---|
| `integration/patient-detail.expected.ts` | Typed expected values for patient scraper assertions |
| `integration/prescription-detail.expected.ts` | Typed expected values for prescription scraper assertions |
| `integration/pagination.expected.ts` | Expected pagination row counts |
| `integration/run-patient-test.ts` | Login + scrape + assert patient fields |
| `integration/run-prescription-test.ts` | Scrape + assert DT260225004 fields; write to DB + verify + cleanup |
| `integration/run-prescription-40-test.ts` | Migrate 40 prescriptions list+detail → DB; assert counts (no cleanup) |
| `integration/run-pagination-test.ts` | Paginate list + count rows |
| `integration/run-paginate-40-test.ts` | Smoke test: 40 items across 2 pages without changing page size |
| `integration/run-migration-test.ts` | Migrate 40 patients → MinIO + Postgres (end-to-end) |
| `integration/run-infra-test.ts` | Assert DB + MinIO are reachable |
| `integration/run-sort-test.ts` | Assert patient list sortable by create date, logs date columns |
| `integration/run-fields-log-test.ts` | Log `createdDateRaw` + `lastExamDateRaw` for BN260225002, no DB |
| `integration/run-db-refresh-test.ts` | DB upsert test: insert → update → COALESCE null-keep → cleanup BN260225002 |
| `integration/BN260225002.html` | Saved HTML fixture — patient detail page |
| `integration/DT260225004.html` | Saved HTML fixture — prescription detail page |

---

## Key file details

### `index.ts` — CLI dispatch

Entry point only. Parses `--action=` flag, looks up function in the action map, calls it. No business logic here. **Debug and discovery actions only** — migration/refresh actions are in `crawler/index.ts`.

| Action flag | Module |
|---|---|
| `debug` | `debug.ts` |
| `snapshot-activities` | `activities.ts` |
| `scout` / `probe` / `xhr-map` | `scout.ts` / `probe.ts` / `xhr-map.ts` |
| `debug-patient-details` | `patient-detail.ts` |
| `debug-presc-details` | `prescription-detail.ts` |
| `debug-inspect` / `snapshot-page` | `debug-inspect.ts` |

### `browser.ts` — Browser singleton

`getBrowserContext()` creates one `Browser` + `BrowserContext` per process. All scrapers use this.
Configured for RPi5 (`--no-sandbox`). Always call `closeBrowser()` at the end of every action.

### `auth.ts` — Session management

1. Reads cookies from `backend/.vietmis-session.json` (path from `shared/config.ts`)
2. If session is invalid (no `#mmenu_profile_link`) → fills login form → saves fresh cookies
3. Returns a logged-in `Page` ready for navigation

### `parse-utils.ts` — Pure parsing helpers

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

### `page-helpers.ts` — WebForms pagination

All list pages share the `ucDMDataManager2` ASP.NET control.

| Function | Purpose |
|---|---|
| `setMaxPageSize(page)` | Sets page-size dropdown to max (200) |
| `getPageCount(page)` | Reads total page count from pager UI |
| `goToPage(page, n)` | Navigates to page N |
| `extractTableRows(page)` | Returns all `<tr>` cell text arrays |
| `extractTableHeaders(page)` | Returns column header names |
| `clearDateRange(page)` | Clears date-from/date-to filter |

### `patient-detail.ts` — Patient scraper

| Export | Returns | Notes |
|---|---|---|
| `collectPatientListRows(page, opts)` | `PatientListRow[]` | All BN codes from list pages |
| `collectBnCodes(page, opts)` | `string[]` | Code-only shorthand |
| `scrapePatientProfile(page, bnCode)` | `PatientProfile` | Full profile: header + exams + image URL + file list |
| `sanitizeProfile(profile)` | `PatientProfile` | Applies `parse-utils.ts` to all text fields |
| `downloadImage(page, profile)` | `void` | Downloads to `exports/images/{BN...}.jpg` |
| `downloadAttachedFile(page, file, destDir)` | `void` | Downloads one attachment |

`PatientProfile` and `PatientListRow` are internal crawler types — defined locally, not in `shared/schema.ts`.
The DB insert type `VietmisPatientInsert` lives in `shared/schema.ts`.

### `refresh-patients.ts` — Incremental sync helper

`collectRefreshRows(page, maxCode, cutoffPrefix)`:
- Opens patient list sorted by "Ngày tạo" descending
- Returns `PatientListRow[]` for patients with code > maxCode (new) or code >= cutoffPrefix (recent)
- Stops early when an entire page has no new or recent rows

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

Targets: `parse-utils.ts` and any `toDbInsert()` transform function.

Vitest is already configured — named projects in `backend/vitest.config.ts`, tests under
`backend/tests/` (not `__tests__/` next to source). No `npm install -D vitest` step and no
per-file test script to add; run the appropriate project (see below).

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

- `.expected.ts` files use `Partial<T>` typed against `shared/schema.ts` — compile error if a field is renamed
- Test runner prints `PASS ✓` / `FAIL ✗` per field; exits 1 on any failure

Tests run through the named vitest projects (`backend/vitest.config.ts`) — there are no
per-scenario `test:crawler:*` / `test:db:*` / `migrate:test:*` scripts:

```bash
cd backend
npm test                  # unit only (no infra)
npm run test:integration  # DB paths against clinic_test (needs Postgres)
npm run test:workflows    # workflow runners against clinic_test
npm run test:crawler      # browser-backed crawler integration (long timeout)
npm run test:zalo         # Zalo library
npm run test:all          # unit + integration + workflows + crawler
```

### Test coverage matrix

| Target | Level | Test file | Default patient |
|---|---|---|---|
| `parseViDateToUnix` | Unit | `__tests__/parse-utils.test.ts` | n/a |
| `normalizePhone` | Unit | `__tests__/parse-utils.test.ts` | n/a |
| `sanitizeName` / `sanitizeText` | Unit | `__tests__/parse-utils.test.ts` | n/a |
| `toDbInsert()` transforms | Unit | `__tests__/migrate-patients.test.ts` | n/a |
| `createdDateRaw` + `lastExamDateRaw` from list | Integration (log only) | `integration/run-fields-log-test.ts` | BN260225002 |
| List sort by `Ngày tạo` | Integration (log only) | `integration/run-sort-test.ts` | first 3 rows |
| `upsertPatient()` COALESCE behavior | Integration (DB) | `integration/run-db-refresh-test.ts` | BN260225002 |
| `scrapePatientProfile()` | Integration (browser) | `integration/run-patient-test.ts` | BN260225002 |
| Full migrate pipeline | Integration (DB + MinIO) | `integration/run-migration-test.ts` | BN260225002 |
| Pagination + list collect | Integration (browser) | `integration/run-pagination-test.ts` | first N rows |
| DB + MinIO reachable | Integration (infra) | `integration/run-infra-test.ts` | n/a |
| `scrapePrescDetailTyped()` + `upsertPrescription()` | Integration (DB) | `integration/run-prescription-test.ts` | DT260225004 |
| Prescription bulk migrate (list+detail→DB) | Integration (DB) | `integration/run-prescription-40-test.ts` | first 40 DT codes |

---

## CLI reference

```bash
# Debug / discovery (vietmis-crawler):
npm run crawler -- --action=debug
npm run crawler -- --action=debug-patient-details --codes=BN260225002
npm run crawler -- --action=debug-presc-details --codes=DT260225004
npm run crawler -- --action=debug-inspect [--path=/_a1_...]
npm run crawler -- --action=snapshot-activities

# Migration / refresh (crawler service) — there is no `npm run migrate` script;
# use the shortcuts or the generic `crawler -- --action=<...>` form:
npm run migrate:patients          # = crawler -- --action=migrate-patients
npm run migrate:prescriptions     # = crawler -- --action=migrate-prescriptions
npm run migrate:medicines         # = crawler -- --action=migrate-medicines
npm run crawler -- --action=refresh-patients [--days=N]
npm run crawler -- --action=full-refresh [--days=N]
npm run crawler -- --action=integrity-check
```

---

## Zalo message rules — data freshness

These rules apply to any code that prepares or sends Zalo messages based on patient/prescription data.

**30-minute safety window:**
Nurses may update prescription notes, diagnosis, or medicines for up to 30 minutes after an examination.
Never send Zalo messages based on data written less than 30 minutes ago. Use `last_synced_at` or `created_at_unix` to check age before scheduling a message.

**Primary source — the DB (`vietmis_prescriptions`):**
The production send path reads prescription/patient data from `vietmis_prescriptions` /
`vietmis_patients` in Postgres — it does **not** re-scrape via Playwright before every send.
Ingestion keeps those rows fresh over HTTP (`services/vietmis-http`, wired into
`cron-incremental-prescription-refresh`); Chromium is no longer on the pre-send path. The
old "always re-scrape with `scrapePatientProfile()` before each send" rule is obsolete.

**Freshness is enforced on the ingested rows, not by re-scraping:**
Rely on `last_synced_at` / `created_at_unix` on the DB row to apply the 30-minute safety
window above; a stale row is a data-freshness problem for ingestion to fix, not a reason to
launch a browser at send time.

**Batch send pattern:**
1. Collect patient codes for the batch
2. For each: read the current `vietmis_prescriptions` / `vietmis_patients` row from the DB
3. Check `created_at_unix` of each prescription — skip if < 30 min old
4. Send only after the freshness check passes

---

## Report commands

```bash
npm run report:patient -- --patient=BN260225002   # Playwright live scrape
npm run report:db                                  # DB read all (default limit 50)
npm run report:db -- --patient=BN260225002        # DB read single patient
npm run report:db -- --limit=10                   # DB read first 10 patients
```

(The Makefile is infra-only — there are no `make report-patient` / `make report-db`
targets. Use the `npm run report:patient` / `npm run report:db` commands above.)

---

## Adding a new scraper — checklist

1. Define crawler type in `shared/schema.ts` with `Crawler` prefix
2. Write scraper in new `{name}.ts` file — returns typed structs, no DB imports
3. Write unit tests for any pure transform functions
4. Add `integration/run-{name}-test.ts` + `integration/{name}.expected.ts`
5. Register debug action in `vietmis-crawler/index.ts`
6. If sync to DB is needed, add upsert function in `db-sync/`, wire in `crawler/single.ts`
7. Add `npm run` script to `backend/package.json` and `make` target to `Makefile`
