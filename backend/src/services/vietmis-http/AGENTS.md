# vietmis-http — Browser-free typed HTTP client

Type-safe client for `clinic.vietmis.vn` that extracts data **without a browser**.
**Login is also browser-free** — it replays the ASP.NET WebForms login form over
`fetch` (GET the login page for `__VIEWSTATE`, POST username/password → `__s__`
identity cookie). Verified live: the login page has no `__EVENTVALIDATION`, captcha,
or JS-computed field. Headless Chromium is kept **only as a fallback** if that form
replay ever fails (markup change). All data — activity feed, patient/prescription
detail, list pagination — is `fetch` + parsed to the shared `Crawler*` types.

**Why:** vietmis is old ASP.NET WebForms — no JSON API, every "XHR" returns HTML. The
existing scrapers already parse HTML strings (`parse*Html` are pure functions), so the
browser DOM is unnecessary for extraction. Removing it removes the per-run Chromium boot
(288×/day on the 5-min heartbeat) that dominated scheduler RAM on the 2 GB VPS.

**Up:** [AGENTS.md](../../../../AGENTS.md)
**Reuses (pure parsers, no browser launched at import):** [vietmis-crawler](../vietmis-crawler/AGENTS.md) — `parsePatientProfileHtml`, `parsePrescDetailHtml`, `parse-utils`, and `browser.ts`/`auth.ts` for the login step only.
**Shared:** [shared/schema.ts](../../../shared/schema.ts) · [shared/config.ts](../../../shared/config.ts)

---

## File map

| File | Purpose |
|---|---|
| `index.ts` | `VietmisClient` facade + `createVietmisClient()`. Throwing + `*Safe` (Result) methods, `checkAuth()`. Re-auths once on cookie expiry; persists the cookie to the session file. |
| `session.ts` | Identity-key manager. Loads the cached cookie (no browser); logs in only when missing/rejected. Config- and Playwright-free (login injected). |
| `http-login.ts` | Browser-free login — parses + POSTs the WebForms login form → `__s__` cookie. `parseLoginForm` is pure/testable. |
| `http-client.ts` | Cookie `fetch` with deadline (`AbortSignal.timeout`), bounded retries on transient failures, login-page detection, typed error mapping. Injectable `fetchImpl`. |
| `errors.ts` | `VietmisError` hierarchy discriminated by `kind` (`auth`/`http`/`not_found`/`network`/`timeout`/`parse`) + `Result<T>` helpers. |
| `activity.ts` | `fetchActivities()` — the 5-min heartbeat. Parses the `/ajaxh.axd` HTML fragment. |
| `patient.ts` | `fetchPatientProfile()` → `CrawlerPatientProfile` (reuses the crawler parser + `toSchemaProfile`). |
| `prescription.ts` | `fetchPrescriptionDetail()` → `CrawlerPrescriptionDetail`; `parsePrescriptionListHtml` + viewstate pagination (`fetch*ListFirst/NextPage`). |
| `integration/run-http-parity.ts` | Live check: client structs vs the browser path for `BN260225002`/`DT260225004`. `npm run http:parity`. |

---

## Usage

```ts
import { createVietmisClient } from "./services/vietmis-http";

const client = createVietmisClient({ timeoutMs: 30_000, retries: 2 });

const live    = await client.checkAuth();                     // is the cached cookie still valid? (no login)
const items   = await client.getActivities();                 // throws VietmisError; logs in over HTTP if needed
const profile = await client.getPatientProfile("BN260225002");
const detail  = await client.getPrescriptionDetail("DT260225004");
const rows    = await client.collectPrescriptionList({ maxPages: 5 });

// throw-free variant
const r = await client.getPatientProfileSafe("BN260225002");
if (!r.ok) { if (r.error.kind === "not_found") { /* … */ } }
else { use(r.value); }
```

---

## Rules

- **No browser for extraction OR login.** Login is HTTP (`http-login.ts`); the headless
  browser is a fallback only. Never add a browser call for data. New pages: fetch HTML via
  `httpGetHtml`/`httpPostForm` and parse with cheerio.
- **`__s__` presence ≠ authenticated** — an unauthenticated `__s__` is issued on first
  visit. Confirm auth by content (login-page markers), which the client does.
- **Return shared types.** Every fetch returns a `Crawler*` type from `shared/schema.ts`.
- **No `as X` on live HTML** — parse with the pure parsers; they return typed structs.
- **All failures are typed.** Map new failure modes onto an existing `VietmisErrorKind`;
  don't throw bare `Error`.
- This module is **additive** — it does not replace the scheduler's crawler path. Wiring it
  into `incremental-prescription-refresh` (to drop the per-run Chromium boot), then removing
  Playwright/Chromium from the scheduler image entirely (`bookworm-slim` → `alpine`), are
  follow-ups — the HTTP login already makes them possible.

---

## Testing

- Unit (no env/network): `tests/unit/vietmis-http/*.test.ts` — errors, client (mocked `fetchImpl`),
  activity/list parsers, session. `npm test`.
- Live parity (creds + network): `npm run http:parity` — client structs vs browser path.
- Live browser-free login: `npm run http:login` — cold HTTP login + `checkAuth()`.
  (run both with `NODE_ENV=production` for the account that has data.)
