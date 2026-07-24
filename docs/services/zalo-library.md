---
name: zalo-shared-library
description: Shared library contract for the Zalo OA API client — pure platform library with no workflow or domain knowledge, used by any service that needs to send messages or look up contacts.
---

# Zalo Shared Library

> Status: CURRENT — verified 2026-07-21 (file map, token cadence, and error surface checked against `backend/src/shared/zalo/`)

Pure Zalo platform library. Handles all direct HTTP calls to the Zalo OA API.
Has **no knowledge of workflows, cron jobs, or patient domain logic**.

Any service that needs to send a Zalo message or look up a contact imports from here.

---

## File map

| File | Purpose |
|---|---|
| `auth.ts` | OA access token management — cached reads + file-based storage. `getAccessToken()` is a **pure reader** (never refreshes); `refreshTokens()` (scheduler-only, every 4 h + boot) is the **sole** writer/rotator |
| `client.ts` | Centralized HTTP client for all Zalo API surfaces — OA (`callOaApi`), ZBS (`callZbsApi`), OAuth; single auth-retry on token errors |
| `send.ts` | Send text messages (OA API) and ZBS template messages (ZBS API) |
| `contacts.ts` | Look up a Zalo user ID by phone number; link contact to client |
| `errors.ts` | Zalo error-code catalog + `ZaloApiError` (category getters, `isRetryable`) + `assertZaloSuccess` |
| `templates.ts` | Typed send helpers for registered ZBS templates (IDs hardcoded post-registration) |
| `admin-notify.ts` | Notify OA admins about new schedules via free-text chat (`/message/cs`) |

Tests live in `backend/tests/zalo/` (vitest project `zalo`: `auth`, `lookup`,
`send-text`, `send-templates`) — run `npm run test:zalo`. The old
`__tests__/run-zalo-*-test.ts` standalone runners no longer exist.

---

## API

### `auth.ts`

```typescript
getAccessToken(): Promise<string>
// → returns valid OA access token from in-memory cache or .secrets/zalo-tokens.json
// → PURE READER — never triggers OAuth refresh. Cache-first; re-reads the token file
//   if the cache is missing/expired; throws if the FILE itself is past expiry (the
//   scheduler's refresh is down → an operator is paged). refreshTokens() is the only writer.

refreshTokens(): Promise<void>
// → exchanges refresh_token for new pair via Zalo OAuth API
// → writes new tokens to .secrets/zalo-tokens.json + updates cache

invalidateCache(): void
// → clears in-memory token cache (call on -201 auth error)
```

ZBS template IDs are **not** read from a file — they are hardcoded as `TEMPLATE_ID` in
`templates.ts` (post-registration constants); there is no `readTemplates()` function.

### `send.ts`

```typescript
sendText(zaloUserId: string, text: string): Promise<string>
// → OA API (openapi.zalo.me) — free, requires 48h CS window
// → returns zalo message_id; logs to zalo_messages (direction='out')

sendTemplate(phone: string, templateId: string, params: Record<string, string>): Promise<string>
// → ZBS API (business.openapi.zalo.me) — paid per message
// → phone auto-normalized to "84XXXXXXXXX" format

normalizePhoneForZalo(phone: string): string
// → "0900000000" → "84900000000", "+84..." → "84...", etc.
```

### `contacts.ts`

```typescript
lookupByPhone(phone: string): Promise<string | null>
// → zalo_user_id or null. Checks zalo_contacts table first, then Zalo API.

linkToClient(clientId: string, zaloUserId: string): Promise<void>
// → updates clients.zalo_contact_id
```

---

## Errors

All Zalo failures surface as `ZaloApiError` (`errors.ts`) — carries the numeric Zalo
`code`, a `category` (`auth` | `rate_limit` | `quota` | `delivery` | `template` |
`permission` | `payment` | `server` | …), the raw response, and boolean getters
(`isAuthError`, `isRateLimit`, `isDeliveryError`, …). `isRetryable` is true for
`rate_limit` / `server` / `auth` categories. Use `assertZaloSuccess(response)` to
convert a raw Zalo response into a throw. (The `ZaloRateLimitError` /
`ZaloDeliveryError` classes documented here previously never shipped.)

---

## Config

Static credentials from `shared/config.ts`:
- `config.zalo.appId` — Zalo App ID
- `config.zalo.secretKey` — Zalo app secret key
- `config.zalo.oaId` — Official Account ID
- `config.zalo.apiBase` — OA API base (`openapi.zalo.me`)
- `config.zalo.zbsApiBase` — ZBS API base (`business.openapi.zalo.me`)
- `config.zalo.secretsDir` — path to secrets directory

Dynamic tokens from `.secrets/zalo-tokens.json` (managed by `auth.ts`):
- Access token (25h validity, auto-refreshed)
- Refresh token (3 months, single-use, rotates on each refresh)

Template IDs are hardcoded as `TEMPLATE_ID` constants in `shared/zalo/templates.ts`
(post-registration) — not read from any file.

---

## Authentication & token lifecycle

Tokens stored in `.secrets/zalo-tokens.json` (file-based, not DB). `backend-scheduler` is the sole writer:
- **Startup:** `refreshTokens()` runs before cron jobs start
- **Cron:** `cron-zalo-token-refresh` every **4 h** (`0 */4 * * *` in `scheduler.ts` — 25 h access-token validity gives ~6 retry slots before expiry)

Other services cache the token in memory. On auth failure (-201), they call `invalidateCache()` and retry, which re-reads the JSON file.

Initial tokens obtained manually from Zalo API Explorer, validated via `npm run zalo:auth`.

---

## Cost and delivery preference

| Mode | Function | API base | Cost | Requirement |
|---|---|---|---|---|
| Direct OA text | `sendText()` | `openapi.zalo.me` | Free | Patient followed OA + interacted within 48h |
| ZBS template via UID | OA template API | `openapi.zalo.me` | Lower (`price_uid`) | Patient followed OA |
| ZBS template via SĐT | `sendTemplate()` | `business.openapi.zalo.me` | Higher (`price_sdt`) | Phone number only |

**Strategy:** Always attempt UUID lookup first (`lookupByPhone`). Only fall back to ZBS template when the patient hasn't followed the OA. Encourage patients to follow the OA during clinic visits to convert them to free messaging.

## Zalo API Reference

For full Zalo ZBS (Zalo Business Solutions) API documentation — template types, components, parameter types, sending endpoints (SĐT vs UID), webhooks, and error codes — see [docs/research/zalo-zbs-api-reference.md](../research/zalo-zbs-api-reference.md).

---

## Rules

- **Never import** from `services/` — this is a library, not a service.
- Every outbound message **must** be logged to `zalo_messages` before returning.
- On delivery failure, throw `ZaloApiError` (there is no `ZaloDeliveryError`) — callers
  decide whether to retry (`isRetryable` / the `delivery` category getter).

---

## Healthy run looks like

A library — healthy behavior shows up inside its callers:

- **Token lifecycle (scheduler):** `Zalo tokens refreshed on startup`, then a quiet
  `zalo-token-refresh complete` every 4 h; `.secrets/zalo-tokens.json` mtime advances;
  `/health/zalo-token` always reports ~21–25 h remaining (the token never gets close to
  expiry when refresh is healthy).
- **Sends (workflows / api):** a successful `sendTemplate`/`sendText` returns a
  `message_id` and writes one `zalo_messages` row `direction='out'` before returning
  (⚠ success-only — a failed send leaves **no** row, audit DEL-5; failures surface as
  `ZaloApiError` in the caller's log with its numeric code + category).
- One transparent auth-retry on token errors (`client.ts` — invalidate cache, re-read,
  retry once) is normal and logs at warn, not error.

## Validate

Dev — dedicated vitest project (`tests/zalo/`; live-API tests need real Zalo creds in
env, they are not pure mocks):

```bash
cd backend && npm run test:zalo             # auth · lookup · send-text · send-templates
cd backend && npm run zalo:auth             # one-shot token sanity check
```

Prod — token health + recent outbound traffic
([../operations/verification.md](../operations/verification.md) step 5):

```bash
docker exec clinic_backend_scheduler node -e \
  "fetch('http://localhost:3001/health/zalo-token').then(r=>r.text()).then(console.log)"
docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c \
  "SELECT direction, message_type, count(*) FROM zalo_messages
    WHERE sent_at > now() - interval '7 days' GROUP BY 1,2;"
```
