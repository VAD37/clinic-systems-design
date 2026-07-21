---
name: design-inbound-webhook
description: System 6 — the Zalo OA inbound webhook (currently disabled) that receives OA events and admin commands, with verified payloads and Zalo-retry-safe error handling.
---

# System 6 — Inbound Webhook

> Status: TARGET-DESIGN (design of record, not current state)

**Read after [`readme.md`](readme.md) and [`data-and-contracts.md`](data-and-contracts.md).**

> **Status: disabled.** Built but gated behind `profiles:[disabled]` in `docker-compose.prod.yml`
> (`backend-zalo`, line 216). This doc is the design for when it goes live.

## Role

System 6 is the clinic's **inbound edge from Zalo**: the single HTTP surface that receives
Official Account (OA) callbacks — a patient follows the OA, a patient sends a chat message, an
admin types a slash-command — verifies they genuinely came from Zalo, and turns each one into a
durable, typed fact the rest of the system can act on. It runs as the `backend-zalo` container
(entrypoint `index-zalo.ts`), an Express server mounting one route pair (`services/zalo/webhook.ts`).

It is deliberately **thin and low-volume** — a single-clinic OA, a handful of events a day. Its
promise is not throughput; it is **integrity and durability**: nothing accepted from Zalo is lost,
nothing forged is trusted, and every inbound event is either committed or visibly rejected. It
decides nothing about patient communication itself — outbound replies are *enqueued*, not sent
here (see [`delivery-and-outbox.md`](delivery-and-outbox.md)).

## Domain (what it owns)

- The two OA webhook routes: `GET /webhook/zalo` (Zalo's subscription challenge) and
  `POST /webhook/zalo` (live events).
- **Signature verification** of every callback before a single field is read.
- The **admin command grammar** (`/command [args]`), its validation and allow-list, and the
  durable `admin_commands` intake — the operator's chat-driven control surface for
  crawler/workflow triggers. (Execution lives with the scheduler, which owns the jobs the
  commands invoke — see Outputs.)
- **Idempotent intake**: recording the OA event id so a Zalo redelivery is a no-op.

It does **not** own: the outbound Zalo client (`shared/zalo/`, used by System 4), the token/phone
verification used by the mini-app (`verify-token.ts`, `resolve-phone.ts` belong to the Public API
path, System 5), the workflows an admin command triggers (System 3), or the tables it writes
(System 2).

## Inbound event types (minimal, by design)

| Event | Source | Action |
|---|---|---|
| `follow` | patient follows the OA | Upsert a `zalo_contacts` row (ZaloUserId ↔ known); log; no reply. |
| `unfollow` | patient unfollows | Mark the contact inactive; log. Outbound to them will now fail — recorded, not thrown. |
| `user_send_text` (non-command) | patient chat message | Record that the **48-hour customer-service window** is open for this ZaloUserId (System 4 may then send free-form, not template-only); log. No auto-reply — *no medical-advice automation* (AGENTS.md core rule 5). |
| `user_send_text` starting `/` | **configured OA admin only** | Parse + allow-list check; **persist a durable `admin_commands` row** and ack. `backend-scheduler` executes it and replies via the outbox (see Outputs). |

Anything else is logged as a known-but-unhandled event and acknowledged. The admin allow-list is a
single configured `ZaloUserId` (or small set) from `shared/config.ts` — a `/command` from any other
sender is rejected, never executed.

## Inputs (the webhook contract — parsing + signature verification)

Two-step gate on `POST /webhook/zalo`, in order, **before** any handler runs:

1. **Authenticity.** Zalo signs OA callbacks: the payload carries a `mac` derived from the app
   secret over the raw request body (+ appid + timestamp). Recompute it over the **raw** bytes and
   constant-time compare. Mismatch → `401`, log an `AppError{kind:"auth"}`, do not parse. This
   closes the current total absence of verification — today `req.body` is trusted on sight
   (`webhook.ts:34`).
2. **Shape.** `parseWebhookEvent(unknown): Result<WebhookEvent>` (System 2, zod-backed) validates
   the envelope — `event_name`, `sender.id`, `message.text`, `message.msg_id`, `timestamp` — and
   brands `sender.id` as a `ZaloUserId`. Malformed → `400` and a loud log, **never** a silent
   field-by-field cast. This replaces `event?.event_name as string` / `(event?.message as
   Record<string,unknown>)?.text as string` (`webhook.ts:44,47`) — the **DATA-3** defect.

The `GET` route answers Zalo's subscription challenge (the current `hub.challenge` echo at
`webhook.ts:30` is a placeholder — replace with Zalo's actual verification handshake on enable).

## Outputs (what it emits, to whom)

- **`zalo_contacts` rows** (System 2): follow/unfollow state and the customer-service-window
  timestamp — the phone ↔ ZaloUserId cache that System 4 reads to choose a channel.
- **`outbox_messages` rows** (System 2/4): every admin-command reply and any acknowledgement to a
  patient is an outbox row (`aggregate_type:"admin_notify"`), **not** an inline `fetch` to Zalo.
  Same durability, dedup, retry, and audit as all other outbound traffic — see
  [`readme.md` §5.4/§5.5](readme.md#54-transactional-outbox-system-4).
- **Structured log events** (System 7): every inbound callback is one `LogEvent` with a
  `correlationId` minted at intake and threaded into the triggered workflow and the enqueued reply
  (see [`readme.md` §5.6](readme.md#56-structured-log--correlation-system-7)).
- **`admin_commands` rows** (System 2/3): a validated admin command becomes a **durable command
  row**, never an in-process call. The webhook runs in `backend-zalo`; the jobs a command
  triggers (`runWorkflowForPrescription`, `runPendingPostCheckups`, `crawlerDebug`, …) live in
  `backend-scheduler`, a **different container** — "invoke the function" is unimplementable
  across that process boundary, and the scheduler is the sole owner of the crawler lock and
  the browser anyway. So the webhook persists the command and acks `200`; `backend-scheduler`
  **polls the table every 30 s**, claims the row, executes the mapped job, and enqueues the
  admin's success/failure reply as an outbox row on completion. Sketch:

  ```sql
  CREATE TABLE admin_commands (
    id           uuid PRIMARY KEY,
    command      text NOT NULL,                    -- validated verb from the grammar
    args         jsonb NOT NULL DEFAULT '{}',
    status       text NOT NULL DEFAULT 'pending',  -- 'pending'|'claimed'|'done'|'failed'
    requested_by text NOT NULL,                    -- the admin ZaloUserId
    result       jsonb,                            -- summary / AppError for the reply
    created_at   timestamptz NOT NULL DEFAULT now(),
    claimed_at   timestamptz,
    finished_at  timestamptz
  );
  ```

  This is the outbox philosophy applied inbound — durable intent first, execution by the
  single owner of the resource, reply as a durable outbox row — and it fixes the
  execution-timing-vs-ack problem in the same move: the `200` never waits on a crawl, and a
  slow command can no longer collide with Zalo's webhook timeout.

## Retry & delivery semantics (the Zalo-retries-on-non-200 contract)

Zalo redelivers an OA callback that does **not** receive a `2xx`. Today's handler weaponises this
against itself: it replies `200 {status:"received"}` *first* (`webhook.ts:39`), then runs
`handleEvent(event).catch(()=>{})` (`:35`) in a detached promise with an **empty catch**. If
handling throws, Zalo has already been told "received" — it **never retries**, and the event is
**totally lost** (audit **ERR-7**). The admin `/command` path is worse: it runs through
`runService` but the **result is discarded** (`:65`) and the `200` is already out, so a failed
command gives the admin **no feedback at all** — it looks accepted and does nothing.

The target inverts the ordering into an **ack-after-durability** contract:

```
POST /webhook/zalo
  1. verify mac ................... bad → 401 (no retry wanted: it isn't Zalo)
  2. parseWebhookEvent ........... bad → 400 (no retry: malformed, redelivery won't fix it)
  3. dedup on message id ......... seen → 200 (idempotent no-op)
  4. persist intent durably ...... (contact upsert / admin_commands insert / outbox enqueue), in one tx
         ├─ committed ............ → 200  ("received" now means "safely recorded")
         └─ transient failure .... → 5xx  (DB down etc. — let Zalo redeliver)
```

- **Return `200` only after durable acceptance.** A `2xx` is a promise the event is persisted or
  enqueued, not that a background promise was fired. Unrecoverable-but-retryable faults (DB
  unreachable) return **non-2xx** so Zalo redelivers instead of dropping.
- **Idempotent intake.** Zalo may redeliver even a successful event; dedup on the OA **message id**
  makes a redelivery a no-op — the same principle as the outbox `dedup_key`
  ([`readme.md` §5.4](readme.md#54-transactional-outbox-system-4)). At-least-once in,
  idempotent effect.
- **Admin gets an answer.** The scheduler records the command outcome on the `admin_commands`
  row and enqueues a reply outbox row on success **and** failure, so the operator always learns
  whether `/crawl debug` or `/workflow post-exam run DT…` actually ran. Failure feedback is the
  whole point of a control surface — and because the reply is generated where the command
  actually executed, it survives the container split.

The `mac`-fail and `parse`-fail cases return `4xx` **on purpose**: a forged or malformed body is
not something a redelivery repairs, so we decline it loudly rather than invite a retry storm.

## Data contracts & types (cite readme §5)

- **Branded IDs** — [`readme.md` §5.1](readme.md#51-branded-identifiers-system-2). `sender.id`
  becomes a `ZaloUserId` at parse; a resolved phone is a `Phone`. No bare strings cross into
  `zalo_contacts` or `outbox_messages`.
- **Error taxonomy & `Result<T>`** — [`readme.md` §5.2](readme.md#52-domain-error-taxonomy-system-2-used-everywhere).
  Signature failure → `AppError{kind:"auth"}`; malformed body → `kind:"parse"`; DB fault →
  `kind:"db"` with SQLSTATE. Command handlers return `Result<T>`; the dispatcher reads `.ok`
  instead of firing-and-forgetting.
- **`parseWebhookEvent(unknown): Result<WebhookEvent>`** — the zod boundary function, listed in the
  [`data-and-contracts.md`](data-and-contracts.md) boundary table (DATA-3 row). It is the only way
  a raw callback becomes a typed event.
- **Outbox envelope** — replies use the shared `OutboundMessage`
  ([`readme.md` §5.5](readme.md#55-message-envelope-systems-3456--zalo)); this system is a
  *producer* only.

## Failure handling

- **Forged / unsigned payload** → `401`, `kind:"auth"` logged, no state touched.
- **Malformed payload** → `400`, `kind:"parse"` logged; a vietmis/Zalo schema drift **fails loud**.
- **Unknown-but-valid event** → `200`, recorded as unhandled; never a crash.
- **Unauthorised `/command`** → rejected, logged with the offending `ZaloUserId`; not executed.
- **Command execution fails (in the scheduler)** → the `admin_commands` row is marked `failed`
  with the `AppError` in `result`, and an error reply is enqueued to the admin. The webhook's
  `200` stands — the *intake* succeeded; the *command* failed, visibly.
- **Command row never claimed** (scheduler down) → the row sits `pending`; a stale pending
  command surfaces on the health report (System 7), and the scheduler catches up on restart.
- **DB / infra transient** during intake → `5xx`, so Zalo redelivers; idempotent dedup makes the
  redelivery safe. No empty catches anywhere — the `catch(()=>{})` at `webhook.ts:36` is deleted.

## Stack

Node/TypeScript (`strict`, `tsx` → `dist`), **express**, **`zod`** (the `parseWebhookEvent`
boundary — shared with System 2), Postgres via `pg` (contacts + outbox writes). No outbound HTTP
client here: replies go through the outbox. Behind **Traefik + Cloudflare Tunnel** (System 8,
[`platform-and-deploy.md`](platform-and-deploy.md)) when enabled; until then the compose service
stays in the `disabled` profile.

## Current vs Target

| Today | Target |
|---|---|
| `profiles:[disabled]`, no verification, `req.body` trusted (`webhook.ts:34`) | Signature-verified, still gated until enabled — verify `mac` first |
| Field-by-field `as` cast (`webhook.ts:44,47`) — **DATA-3** | `parseWebhookEvent(unknown): Result<WebhookEvent>`, zod, reject loudly |
| `200` sent **before** work; `handleEvent().catch(()=>{})` (`:35`) — **ERR-7** | Ack **after** durable persist/enqueue; `5xx` on transient so Zalo retries |
| Admin command would run in-process in `backend-zalo` — but the jobs live in `backend-scheduler` (unimplementable cross-container); `runService` result discarded (`:65`), no operator feedback | Durable `admin_commands` row; scheduler polls (30 s), executes, replies (success **and** failure) via outbox |
| Reply-sending path doesn't exist (no outbound client) | Replies are `outbox_messages` rows — durable, dedup'd, audited (§5.4/§5.5) |
| No dedup; a Zalo redelivery would re-run the command | Idempotent intake keyed on OA message id — redelivery is a no-op |
| Only `user_send_text` dispatched; follow/unfollow ignored | `follow`/`unfollow`/CS-window recorded to `zalo_contacts`; rest logged-unhandled |
| Errors swallowed, unlogged | Every inbound event a structured `LogEvent` with a threaded `correlationId` |

**Cross-links:** [`readme.md`](readme.md) · [`data-and-contracts.md`](data-and-contracts.md)
(DATA-3, `parseWebhookEvent`) · [`delivery-and-outbox.md`](delivery-and-outbox.md) (replies as
outbox) · [`observability.md`](observability.md) (correlation, structured logs) ·
[`../dev/audit.md`](../dev/audit.md) (**ERR-7**, **DATA-3**).
