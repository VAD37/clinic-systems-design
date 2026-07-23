---
name: vietmis-http-service
description: Browser-free, type-safe HTTP client for clinic.vietmis.vn — HTTP login for the identity cookie, then all data over native fetch + cheerio into the shared Crawler* types.
---

# Vietmis-HTTP Service

> Status: CURRENT — verified 2026-07-21. Now **wired as the path of record for `cron-incremental-prescription-refresh`** (`createVietmisClient` over HTTP); Chromium launches lazily only for image/file downloads. From-scratch crawls use `npm run crawler:http-bootstrap`.

Type-safe client that extracts vietmis data — and logs in — **without a browser**.
Login replays the WebForms login form over `fetch` to obtain the `__s__` identity cookie;
every data read is a plain authenticated `fetch`. Headless Chromium is kept only as a
login fallback if the form markup ever changes.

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
- **Login replicates over `fetch` too.** The login page carries only `__VIEWSTATE` +
  `__VIEWSTATEGENERATOR` — no `__EVENTVALIDATION`, captcha, or JS-computed field — so a
  plain form POST of username/password + those hidden fields returns a 302 and an
  authenticated `__s__` cookie. Verified live. (An *unauthenticated* `__s__` is issued on
  first visit, so auth is confirmed by content, not cookie presence.)

So nothing requires the browser DOM — not even login. On the production host (a Raspberry
Pi 5, `clinic-0`) this **has removed** the Chromium boot that the every-5-min
`incremental-prescription-refresh` heartbeat used to perform just to make one activity POST
(~288 launches/day), the dominant scheduler-RAM spike; Chromium now launches only on the
uncommon path (image/file downloads), and it is possible to drop Chromium from the
scheduler image entirely.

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
| `checkAuth()` | `boolean` | Is the cached cookie still valid? Cheap authed probe; does **not** trigger a login. |
| `…Safe(...)` variants | `Result<T>` | Throw-free — `{ ok, value }` or `{ ok:false, error }`. |

Every data method logs in over HTTP **once** if there is no valid cookie, and retries if
the cached cookie expired (login page detected); all other failures surface as typed
`VietmisError`s. Fresh cookies are persisted to the session file for reuse across processes.

### Error model

`VietmisError.kind` ∈ `auth | http | not_found | network | timeout | parse`. Subclasses:
`VietmisAuthError`, `VietmisHttpError`, `VietmisNotFoundError`, `VietmisNetworkError`,
`VietmisTimeoutError`, `VietmisParseError`. `isTransient(err)` is true for
network/timeout/5xx. Use the `*Safe` methods for `Result`-style handling.

---

## Boundaries

- **No browser** for extraction or login. The headless browser (`vietmis-crawler/browser.ts`
  + `auth.ts`) is a login fallback only, invoked if the HTTP form replay fails.
- Returns only shared `Crawler*` types; parsing reuses `vietmis-crawler` pure parsers.
- Config is read only at the facade (`index.ts`) / session wiring; the client, parsers,
  login-form parser, and error layer are config-free and unit-testable with an injected
  `fetchImpl`.

## Done / not in this service yet

- **Done:** wired into `scheduler/incremental-prescription-refresh` as the path of record —
  the per-run Chromium boot on the common path is gone (Chromium now launches lazily only
  for image/file downloads).
- Not yet: removing Playwright/Chromium from the scheduler image (`bookworm-slim` → `alpine`,
  ~400 MB + `mem_limit` 1280m → ~512m). The HTTP path makes this possible; do it once the
  HTTP login has proven fully stable in prod and the download path is also browser-free.
- Not yet: list parsing beyond the prescription list; medicine catalog.

---

## Testing

```bash
cd backend
npm test                 # unit: errors, client (mocked fetch), parsers, login-form, session
npm run http:parity      # live: client vs browser parity (needs creds; use NODE_ENV=production)
npm run http:login       # live: browser-free login + checkAuth() (use a fresh VIETMIS_SESSION_FILE)
```
