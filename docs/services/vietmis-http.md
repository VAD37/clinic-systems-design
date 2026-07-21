---
name: vietmis-http-service
description: Browser-free, type-safe HTTP client for clinic.vietmis.vn — headless login for the identity cookie, then all data over native fetch + cheerio into the shared Crawler* types.
---

# Vietmis-HTTP Service

Type-safe client that extracts vietmis data **without running a browser for extraction**.
Chromium is launched **only** to log in once (to obtain the `__s__` identity cookie);
every data read is a plain authenticated `fetch`.

Companion to [vietmis-crawler.md](vietmis-crawler.md) (the Playwright scraper it partially
replaces) — it reuses that service's **pure HTML parsers** and its login flow.

**Source:** `backend/src/services/vietmis-http/` · **Contracts:** [shared/schema.ts](../../backend/src/shared/schema.ts)

---

## Why this exists

vietmis runs old ASP.NET WebForms. A live discovery scan (42 pages, plus a focused
re-scan) confirmed:

- **No JSON API.** List pages make zero XHR; data is server-rendered HTML with
  `__doPostBack` / `__VIEWSTATE` pagination. The only JSON endpoint (`/fmgr.axd`) is the
  file manager and carries no clinical data.
- Detail pages (`/patient/{BN}`, `/presc/{DT}`), file/image downloads, and the activity
  feed (`/ajaxh.axd`) are all **plain authenticated HTTP** — the existing crawler already
  fetched them via `page.request.get` (Playwright's HTTP client), not the DOM.
- **WebForms pagination replicates over `fetch`**: parse the hidden `__VIEWSTATE` fields
  from page 1 and POST them back with `txt_PageIndex=N`. Verified live (page 2 returned
  real rows).

So the browser DOM was only ever needed to submit the login form. Everything else runs
browser-free. On the 2 GB production VPS this removes the Chromium boot that the every-5-min
`incremental-prescription-refresh` heartbeat performed just to make one activity POST
(~288 launches/day), the dominant scheduler-RAM spike.

**Live parity:** the client's patient / prescription / activity structs are byte-identical
to the browser path for the scratch codes (`npm run http:parity` → all checks pass).

---

## Public surface

`createVietmisClient(opts?)` → `VietmisClient`:

| Method | Returns | Notes |
|---|---|---|
| `getActivities(tab=1)` | `ActivityItem[]` | The heartbeat feed. tab 1=Đơn thuốc, 2=CLS, 3=Hóa đơn. |
| `getPatientProfile(code, dates?)` | `CrawlerPatientProfile` | `GET /patient/{BN}`. |
| `getPrescriptionDetail(code)` | `CrawlerPrescriptionDetail` | `GET /presc/{DT}`. |
| `collectPrescriptionList(opts?)` | `CrawlerPrescriptionListRow[]` | Viewstate pagination, deduped. `maxPages` (default 10), `maxRows`. |
| `…Safe(...)` variants | `Result<T>` | Throw-free — `{ ok, value }` or `{ ok:false, error }`. |

Every method re-runs the headless login **once** and retries if the cached cookie has
expired (login page detected); all other failures surface as typed `VietmisError`s.

### Error model

`VietmisError.kind` ∈ `auth | http | not_found | network | timeout | parse`. Subclasses:
`VietmisAuthError`, `VietmisHttpError`, `VietmisNotFoundError`, `VietmisNetworkError`,
`VietmisTimeoutError`, `VietmisParseError`. `isTransient(err)` is true for
network/timeout/5xx. Use the `*Safe` methods for `Result`-style handling.

---

## Boundaries

- **Login is the only browser use** — reuses `vietmis-crawler/browser.ts` + `auth.ts`.
- Returns only shared `Crawler*` types; parsing reuses `vietmis-crawler` pure parsers.
- Config is read only at the facade (`index.ts`) / session wiring; the client, parsers,
  and error layer are config-free and unit-testable with an injected `fetchImpl`.

## Not in this service (yet)

- Wiring into `scheduler/incremental-prescription-refresh` (drop the per-run Chromium boot).
- Patient/prescription **list** parsing beyond the prescription list; medicine catalog.
- Replacing the login form-submit with an HTTP login (would let the scheduler image drop
  Chromium entirely and move `bookworm-slim` → `alpine`). Kept as headless login per current design.

---

## Testing

```bash
cd backend
npm test                 # unit: errors, client (mocked fetch), parsers, session
npm run http:parity      # live: client vs browser parity (needs creds; use NODE_ENV=production)
```
