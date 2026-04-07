# shared/zalo — Zalo API Library

## Role

Pure Zalo platform library. Handles all direct HTTP calls to the Zalo OA API and ZBS API.
Has **no knowledge of workflows, cron jobs, or patient domain logic**.

Any service that needs to send a Zalo message or look up a contact imports from here.

## Files

| File | Purpose |
|---|---|
| `auth.ts` | OA access token management — cached reads, file-based storage, auto-refresh |
| `client.ts` | Centralized HTTP client — `callOaApi` / `callZbsApi` with auth retry for all three API surfaces |
| `send.ts` | Send text messages (OA API) and ZBS template messages (ZBS API) |
| `contacts.ts` | Look up a Zalo user ID by phone number; link contact to client |
| `__tests__/run-zalo-send-test.ts` | Unit tests for send.ts (mocked HTTP) |
| `__tests__/run-zalo-contacts-test.ts` | Integration tests for contacts.ts (clinic_test DB) |

## API

### `auth.ts`
```typescript
getAccessToken(): Promise<string>
// → valid OA access token from in-memory cache or .secrets/zalo-tokens.json

refreshTokens(): Promise<void>
// → rotate token pair via Zalo OAuth, write to secrets file

invalidateCache(): void
// → clear in-memory cache (call on -201 auth error)

readTemplates(): Promise<{ prescription, reminder, postCheckup }>
writeTemplates(templates): Promise<void>
// → read/write .secrets/zalo-templates.json
```

### `send.ts`
```typescript
sendText(zaloUserId: string, text: string): Promise<string>
// → OA API (openapi.zalo.me) — free, 48h CS window

sendTemplate(phone: string, templateId: string, params: Record<string, string>): Promise<string>
// → ZBS API (business.openapi.zalo.me) — paid per message

normalizePhoneForZalo(phone: string): string
// → "0900000000" → "84900000000"
```

### `contacts.ts`
```typescript
lookupByPhone(phone: string): Promise<string | null>
// → zalo_user_id or null. Checks zalo_contacts table first, then Zalo API.

linkToClient(clientId: string, zaloUserId: string): Promise<void>
// → updates clients.zalo_contact_id
```

## Errors

All Zalo API errors use a single `ZaloApiError` class from `errors.ts`:

```typescript
class ZaloApiError extends Error {
  code: number;          // Zalo error code (e.g. -201, -210, -230)
  category: ZaloErrorCategory;  // "auth" | "rate_limit" | "delivery" | "template" | "client" | "server"
  isRetryable: boolean;  // true for auth, rate_limit, server errors
}

// Helper: throws ZaloApiError if response.error !== 0
assertZaloSuccess(response, context?): void
```

See `errors.ts` for the full error code registry (`ZALO_ERROR_CODES`).

## Config

Static credentials from `shared/config.ts`:
- `config.zalo.appId` — Zalo App ID
- `config.zalo.secretKey` — app secret key
- `config.zalo.oaId` — Official Account ID
- `config.zalo.apiBase` — OA API base (`openapi.zalo.me`)
- `config.zalo.zbsApiBase` — ZBS API base (`business.openapi.zalo.me`)
- `config.zalo.secretsDir` — path to secrets directory

Dynamic tokens in `.secrets/zalo-tokens.json`. Template IDs in `.secrets/zalo-templates.json`.

## Rules

- **Never import** from `services/` — this is a library, not a service.
- Every outbound message **must** be logged to `zalo_messages` before returning.
- On delivery failure, throw `ZaloDeliveryError` — callers decide whether to retry.
- On auth failure (-201), call `invalidateCache()` and retry once before throwing.
