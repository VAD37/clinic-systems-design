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
| `send.ts` | Send text messages and ZBS template messages via Zalo OA API |
| `contacts.ts` | Look up a Zalo user ID by phone number; link contact to client |
| `__tests__/run-zalo-send-test.ts` | Unit tests for send.ts (mocked HTTP) |
| `__tests__/run-zalo-contacts-test.ts` | Integration tests for contacts.ts (clinic_test DB) |

---

## API

### `send.ts`

```typescript
sendText(zaloUserId: string, text: string): Promise<string>
// → returns zalo message_id; logs to zalo_messages (direction='out')

sendTemplate(phone: string, templateId: string, params: Record<string, string>): Promise<string>
// → ZBS fallback for users without OA connection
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

All Zalo credentials come from `shared/config.ts`:
- `config.zalo.oaId`
- `config.zalo.accessToken`
- `config.zalo.zbsTemplateId`

## Zalo API Reference

For full Zalo ZBS (Zalo Business Solutions) API documentation — template types, components, parameter types, sending endpoints (SĐT vs UID), webhooks, and error codes — see [docs/research/zalo-zbs-api-reference.md](../research/zalo-zbs-api-reference.md).

---

## Rules

- **Never import** from `services/` — this is a library, not a service.
- Every outbound message **must** be logged to `zalo_messages` before returning.
- On delivery failure, throw `ZaloDeliveryError` — callers decide whether to retry.
