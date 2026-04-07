---
name: zalo-shared-library
description: Shared library contract for the Zalo OA API client — pure platform library with no workflow or domain knowledge, used by any service that needs to send messages or look up contacts.
---

# Zalo Shared Library

Pure Zalo platform library. Handles all direct HTTP calls to the Zalo OA API.
Has **no knowledge of workflows, cron jobs, or patient domain logic**.

Any service that needs to send a Zalo message or look up a contact imports from here.

---

## File map

| File | Purpose |
|---|---|
| `auth.ts` | OA access token management — cached reads, file-based storage, auto-refresh |
| `send.ts` | Send text messages (OA API) and ZBS template messages (ZBS API) |
| `contacts.ts` | Look up a Zalo user ID by phone number; link contact to client |
| `__tests__/run-zalo-send-test.ts` | Unit tests for send.ts (mocked HTTP) |
| `__tests__/run-zalo-contacts-test.ts` | Integration tests for contacts.ts (clinic_test DB) |

---

## API

### `auth.ts`

```typescript
getAccessToken(): Promise<string>
// → returns valid OA access token from in-memory cache or .secrets/zalo-tokens.json
// → auto-refreshes if <1h from expiry

refreshTokens(): Promise<void>
// → exchanges refresh_token for new pair via Zalo OAuth API
// → writes new tokens to .secrets/zalo-tokens.json + updates cache

invalidateCache(): void
// → clears in-memory token cache (call on -201 auth error)

readTemplates(): Promise<{ prescription, reminder, postCheckup }>
// → reads ZBS template IDs from .secrets/zalo-templates.json
```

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

```typescript
class ZaloRateLimitError extends Error {}   // 429 from Zalo API
class ZaloDeliveryError extends Error {}    // message rejected (invalid user, OA not followed)
```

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

Template IDs from `.secrets/zalo-templates.json` (managed by `zalo-zbs-template.ts` script).

---

## Authentication & token lifecycle

Tokens stored in `.secrets/zalo-tokens.json` (file-based, not DB). `backend-scheduler` is the sole writer:
- **Startup:** `refreshTokens()` runs before cron jobs start
- **Cron:** `cron-zalo-token-refresh` every 20h (safety net)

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
- On delivery failure, throw `ZaloDeliveryError` — callers decide whether to retry.
