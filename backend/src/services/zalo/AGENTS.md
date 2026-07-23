# Zalo Service — Agent Instructions

Handles incoming Zalo Official Account (OA) webhook events.
Mounted on the Express server in [src/index-zalo.ts](../../../index-zalo.ts) (prod: `backend-zalo` container).

**Up:** [AGENTS.md](../../../../AGENTS.md)
**Siblings:** [vietmis-crawler/AGENTS.md](../vietmis-crawler/AGENTS.md) · [scheduler/AGENTS.md](../scheduler/AGENTS.md)
**Shared lib:** [shared/zalo/AGENTS.md](../../../shared/zalo/AGENTS.md) — all outbound Zalo API calls go through there
**Shared:** [shared/runner.ts](../../../shared/runner.ts) · [shared/logger.ts](../../../shared/logger.ts) · [shared/config.ts](../../../shared/config.ts)

---

## File map

| File | Purpose |
|---|---|
| [webhook.ts](webhook.ts) | Route registration + event dispatch + admin command handling |
| [verify-token.ts](verify-token.ts) | `requireZaloAuth` — verifies a Zalo Mini App access token against the Zalo Open API (with `appsecret_proof` HMAC). Load-bearing: used by [index-api.ts](../../../index-api.ts) |
| [resolve-phone.ts](resolve-phone.ts) | Resolves a Zalo Mini App phone number (access-token → phone) |

---

## [webhook.ts](webhook.ts)

### Routes registered on Express

| Route | Method | Purpose |
|---|---|---|
| `/webhook/zalo` | GET | Responds to Zalo OA verification challenge (`hub.challenge`) |
| `/webhook/zalo` | POST | Receives live events — dispatches async, responds 200 immediately |

### Event dispatch

| Event name | Handler |
|---|---|
| `user_send_text` | Extracts `.message.text`, passes to `handleCommand()` |
| _(all others)_ | Ignored — not yet handled |

**Contract:** POST handler always returns `200 { status: "received" }` before doing any work.
`handleEvent()` runs async in the background. Errors are swallowed at the top level — never propagate to the HTTP response. This prevents Zalo from retrying and creating duplicate events.

### Admin commands

Format: `/command [args]` sent as a Zalo chat message.

| Command | Handler | Status |
|---|---|---|
| `/crawl debug` | `crawlerDebug()` from [vietmis-crawler/index.ts](../vietmis-crawler/index.ts) | Working |
| `/crawl export` | `crawlerExportPatients()` | Not yet exported from crawler |
| `/crawl search <name>` | `crawlerSearch(arg)` | Not yet exported from crawler |

Matching: `withoutSlash.startsWith(cmd)` — everything after the command keyword becomes `args`.
All handlers wrapped in [shared/runner.ts](../../../shared/runner.ts) `runService()`.

---

## Current gaps

| Gap | File to update |
|---|---|
| `crawlerExportPatients` not exported | [vietmis-crawler/index.ts](../vietmis-crawler/index.ts) |
| `crawlerSearch` not exported | [vietmis-crawler/index.ts](../vietmis-crawler/index.ts) |
| No other event types handled (`follow`, `unfollow`, `payment`) | [webhook.ts](webhook.ts) |

---

## Adding a new command

1. Add entry to `COMMANDS` map in [webhook.ts](webhook.ts)
2. Ensure the handler function is exported from [vietmis-crawler/index.ts](../vietmis-crawler/index.ts) (if it calls crawler)
3. Wrap long-running work in `runService()` from [shared/runner.ts](../../../shared/runner.ts)

---

## Testing

| What | Level | Notes |
|---|---|---|
| `handleCommand()` dispatch | Unit | Mock `COMMANDS` map — no browser, no network |
| Webhook endpoint response | Unit | Supertest against Express app — assert 200 before handler finishes |
| Live Zalo events | Integration | Requires `ngrok` or tunnel + Zalo OA test account |
