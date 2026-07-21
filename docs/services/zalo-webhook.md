---
name: zalo-webhook-service
description: Service contract for the Zalo inbound webhook handler — receives OA events, dispatches admin commands, always returns 200 before doing work.
---

# Zalo Webhook Service

> Status: CURRENT — verified 2026-07-21. **⚠ This service is DISABLED in production:** the `backend-zalo` container is built but gated behind `profiles: [disabled]` in `docker-compose.prod.yml` — it does not run, and no OA webhook is live.

Handles incoming Zalo Official Account (OA) webhook events.
Mounted on the Express server in `src/index-zalo.ts` (prod: `backend-zalo` container — **disabled, see above**).

**Shared lib:** [docs/services/zalo-library.md](zalo-library.md) — all outbound Zalo API calls go through there  
**Shared:** `shared/runner.ts` · `shared/logger.ts` · `shared/config.ts`

---

## File map

| File | Purpose |
|---|---|
| `webhook.ts` | Route registration + event dispatch + admin command handling |

---

## Routes registered on Express

| Route | Method | Purpose |
|---|---|---|
| `/webhook/zalo` | GET | Responds to Zalo OA verification challenge (`hub.challenge`) |
| `/webhook/zalo` | POST | Receives live events — dispatches async, responds 200 immediately |

---

## Event dispatch

| Event name | Handler |
|---|---|
| `user_send_text` | Extracts `.message.text`, passes to `handleCommand()` |
| _(all others)_ | Ignored — not yet handled |

**Contract:** POST handler always returns `200 { status: "received" }` before doing any work.
`handleEvent()` runs async in the background. Errors are swallowed at the top level — never propagate to the HTTP response. This prevents Zalo from retrying and creating duplicate events.

---

## Admin commands

Format: `/command [args]` sent as a Zalo chat message.

| Command | Handler | Status |
|---|---|---|
| `/crawl debug` | `crawlerDebug()` from `vietmis-crawler/index.ts` | Working |
| `/crawl export` | `crawlerExportPatients()` | Not yet exported from crawler |
| `/crawl search <name>` | `crawlerSearch(arg)` | Not yet exported from crawler |

Matching: `withoutSlash.startsWith(cmd)` — everything after the command keyword becomes `args`.
All handlers wrapped in `shared/runner.ts` `runService()`.

---

## Current gaps

| Gap | File to update |
|---|---|
| `crawlerExportPatients` not exported | `vietmis-crawler/index.ts` |
| `crawlerSearch` not exported | `vietmis-crawler/index.ts` |
| No other event types handled (`follow`, `unfollow`, `payment`) | `webhook.ts` |

---

## Adding a new command

1. Add entry to `COMMANDS` map in `webhook.ts`
2. Ensure the handler function is exported from `vietmis-crawler/index.ts` (if it calls crawler)
3. Wrap long-running work in `runService()` from `shared/runner.ts`

---

## Testing

| What | Level | Notes |
|---|---|---|
| `handleCommand()` dispatch | Unit | Mock `COMMANDS` map — no browser, no network |
| Webhook endpoint response | Unit | Supertest against Express app — assert 200 before handler finishes |
| Live Zalo events | Integration | Requires `ngrok` or tunnel + Zalo OA test account |

---

## Healthy run looks like

**In production: nothing.** The container is disabled (`profiles: [disabled]`) — a
healthy prod state is `clinic_backend_zalo` absent from `docker ps`. If you see it
running, someone enabled the profile deliberately — check with the operator.

When run (dev / if ever enabled): boot logs the Express listen line; the GET
verification challenge answers Zalo's `hub.challenge`; each POST event logs receipt and
returns `200 {"status":"received"}` **before** any work, then background `runService`
lines for dispatched commands. ⚠ Handler errors are swallowed after the 200 —
a failed inbound command is silently lost (audit ERR-7); Zalo will not retry.

## Validate

Dev:

```bash
cd backend && npm run dev        # legacy combined entrypoint mounts the webhook
# or: npm run start:zalo         # the (disabled-in-prod) container entrypoint
```

Unit coverage per the Testing table above (`npm test`). No dedicated vitest project.

Prod — validation is confirming it is **off**:

```bash
docker ps --format '{{.Names}}' | grep -c backend_zalo    # expect 0
```
