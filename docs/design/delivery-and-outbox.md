---
name: design-delivery-and-outbox
description: System 4 — the transactional outbox and durable worker that deliver every outbound Zalo message at-least-once with idempotency, bounded backoff, and dead-lettering.
---

# System 4 — Delivery (Outbox)

> Status: TARGET-DESIGN (design of record, not current state)

**Read after [`readme.md`](readme.md) and [`data-and-contracts.md`](data-and-contracts.md).**

## Role

System 4 is the *only* path from an intent to send a message to an actual Zalo API call. It
owns the guarantee the product was built for (goal 1 in [`readme.md` §1](readme.md#1-vision--goals)):
every notification that *should* go out *does* — **at least once**, deduplicated hard enough
that a patient-visible duplicate is rare — or is visibly dead-lettered when it can't. It has two halves: a **transactional outbox table**
that producers write in the same transaction as their state change, and a **durable worker**
that claims rows, sends them through the existing `shared/zalo/` HTTP layer, and records the
outcome with retry, bounded backoff, and dead-lettering. It does not decide *what* to say or
*when* — that is System 3's ([`workflow-orchestration.md`](workflow-orchestration.md)) job. It
decides *that it happens, reliably*.

## Why an outbox (the problem it removes)

**As of 2026-07-23 the outbox has shipped:** `outbox_messages` + `shared/db/outbox.ts`, with
handlers and the public API now **enqueuing** intent in-transaction and a delivery worker
(`services/delivery/worker.ts`) draining it with retry/backoff + dead-letter. The problem
statement below describes the *prior* design (sends happened **inline**, inside workflow
handlers and inside the public API, by calling `shared/zalo/` directly) and the two data-loss
classes the outbox removes — retained for the rationale:

- **A failed send is terminal.** A workflow handler calls `sendExamConfirm`, the Zalo POST
  throws a transient `-32` rate-limit or a `-200` delivery blip, the event is marked `failed`,
  and nothing ever retries it — the stage *and every downstream stage* are dropped (DEL-2,
  see [`../dev/audit.md`](../dev/audit.md)). The `ZaloApiError` that knew whether the fault was
  retryable is flattened to a `.message` string on the way into `markEventFailed`, so even the
  information needed to retry is gone (ERR-4).
- **A *successful* send can be recorded as a failure.** `zalo_messages` is written
  success-only, *after* the send is asserted good: `assertZaloSuccess` then `logMessage`
  (`shared/zalo/send.ts:133`→`:136`). If that audit INSERT throws after Zalo already accepted
  the message, the patient got it but the event is marked `failed` — and, per DEL-2, never
  retried, or worse, retried into a **duplicate** send (DEL-5).
- **Request-path side-effects are fire-and-forget.** The booking confirmation and admin notify
  fire `void…catch(log)` after the API has already returned `201` (`index-api.ts:620,634`); the
  contact/phone cache writes do the same (`index-api.ts:240,497`). The client is told "success"
  while the message can silently never leave (REQ-1, REQ-2).

The outbox removes all of this by inverting the order: **write the intent durably first, send
later, from one owner.** This is design principle 3 in [`readme.md` §2](readme.md#2-design-principles-cross-cutting-binding-on-every-system).

## Domain (what it owns)

- **`outbox_messages`** — the durable intent table ([`readme.md` §5.4](readme.md#54-transactional-outbox-system-4)).
  It is the queue. Written by producers, drained by the worker.
- **`zalo_messages`** — the send *audit*. Under the target it records **every attempt** with
  its outcome, not just successes (fixes DEL-5). The outbox is "what should happen"; this is
  "what actually happened, each time."
- **The delivery worker loop** — a single-instance drainer that runs in `backend-scheduler`.
- **The mapping** from a raw `ZaloApiError` into an `AppError` (`kind`/`code`/`retryable`), which
  is the one bit the retry policy reads.

It does **not** own token refresh (that stays the scheduler's sole job via
`ZALO_CAN_REFRESH_TOKENS`, `shared/zalo/auth.ts`), the Zalo HTTP client itself, or the decision
to send at all (`notifications_enabled` is checked by the *producer* in System 3, before the
row is ever enqueued).

## The outbox table + worker loop

The table is defined canonically in [`readme.md` §5.4](readme.md#54-transactional-outbox-system-4):
`outbox_messages(id, dedup_key UNIQUE, aggregate_type, aggregate_id, channel, template_id,
payload jsonb, status, attempts, next_attempt_at, last_error jsonb, created_at, sent_at)`. The
worker is a `setInterval` loop in the scheduler container — no broker, in keeping with
"single-node until proven otherwise" ([`readme.md` §2](readme.md#2-design-principles-cross-cutting-binding-on-every-system)).
Each tick:

1. **Claim** a small batch atomically:
   `UPDATE outbox_messages SET status='claimed' WHERE id IN (SELECT id FROM outbox_messages
   WHERE status='pending' AND next_attempt_at <= now() ORDER BY next_attempt_at
   FOR UPDATE SKIP LOCKED LIMIT $batch) RETURNING *`. `SKIP LOCKED` makes a second worker (or a
   double-deploy) safe by construction — it fixes the load-bearing single-instance assumption
   (DEL-7), where today the crawler lock is in-memory only and `send.ts:130`'s
   `tracking_id: clinic_${Date.now()}` defeats any Zalo-side dedup.
2. **Build the envelope** — map the row's `payload` into an `OutboundMessage`
   ([`readme.md` §5.5](readme.md#55-message-envelope-systems-3456--zalo)) and send it through the
   Zalo delivery layer (below), passing `dedup_key` as Zalo's idempotency hint.
3. **Record the outcome, separately from the send.** On success → `status='sent'`, `sent_at=now()`,
   and append an attempt row to `zalo_messages`. Because the audit write is now *after* and
   *independent of* the delivery decision, an audit-write failure can no longer masquerade as a
   delivery failure (fixes DEL-5) — the row is already `sent`, so a redelivery is a no-op.
4. **Retry with backoff** on a retryable `AppError`: `status='pending'`, `attempts = attempts+1`,
   `next_attempt_at = now() + backoff(attempts)`, `last_error = <AppError>`. Backoff is bounded
   exponential (e.g. `min(base·2^attempts, cap)` with jitter), keyed strictly on
   `AppError.retryable` (fixes CRAWL-3, where `client.ts:94` retries auth a single time with no
   backoff and never retries `-32`).
5. **Dead-letter** on a permanent error or once `attempts` exceeds the ceiling: `status='dead'`,
   `last_error` persisted, and an **event-driven alert** emitted through System 7
   ([`observability.md`](observability.md)) — not a next-day aggregate poll (fixes OBS-6).
6. **Reap stale claims.** A crash between claim and outcome would strand a row in `claimed`
   forever. The **reaper** — the same System 3 job that resets stale event claims
   ([`workflow-orchestration.md`](workflow-orchestration.md)); one job, both tables — resets
   outbox rows in `status='claimed'` older than **10 minutes** back to `pending` with
   `attempts = attempts+1`, so a crashed worker costs one attempt and a short delay, never
   the message.

The loop is idempotent at the DB layer: a re-claimed row whose `dedup_key` is already `sent`
is a no-op, and the `UNIQUE(dedup_key)` constraint means a producer that re-enqueues the same
stage inserts nothing new. It is **not** exactly-once end-to-end — see Delivery semantics for
the one window that remains.

## Producers (who enqueues, from where, in what transaction)

Every producer writes its `outbox_messages` row **inside the same DB transaction** as the state
change that justifies the message. That single-transaction rule is what makes the side-effect
durable instead of fire-and-forget.

| Producer | System | Enqueued when | `aggregate_type` |
|---|---|---|---|
| Workflow handlers | 3 ([`workflow-orchestration.md`](workflow-orchestration.md)) | A stage becomes due and `notifications_enabled` is on — row inserted in the txn that advances the event | `workflow_event` |
| Public API booking | 5 ([`public-api.md`](public-api.md)) | Booking confirmation + admin notify, in the same txn as the `miniapp_appointments` insert (fixes REQ-1/REQ-2, replacing the post-`201` `void…catch`) | `appointment` / `admin_notify` |
| Inbound webhook | 6 ([`inbound-webhook.md`](inbound-webhook.md)) | An OA reply owed to an inbound event/command (currently gated) | `admin_notify` |

Producers set `dedup_key = ${aggregate_type}:${aggregate_id}:${stage}` — a **stable** key, never
a timestamp. This is the fix for the current `clinic_${Date.now()}` anti-pattern (DEL-7): the
same logical message always resolves to the same key, so a retry, a redeploy, or a
double-producer collapses to one delivery.

## The Zalo delivery layer (the send channels + error mapping it wraps)

System 4 wraps, and does not replace, the existing `shared/zalo/` library — that library stays
the raw-fault source of truth.

- **Channels.** `send.ts` provides three modes: `sendText` (OA free-text, valid only inside the
  48h customer-service window — free), `sendTemplateByUid` (OA v3 template by Zalo UID, paid),
  and `sendTemplate` (ZBS template by phone, paid per message). `templates.ts:dispatch`
  (`:144`) encodes the routing the worker reuses: if a `zaloId` is present, try the UID path and
  **fall back to the phone path on a delivery/permission failure** (`:155`–`:166`); otherwise go
  straight to phone. Registered template IDs are fixed: `examConfirm 611469`,
  `postCheckup 611468`, `scheduleConfirm 611467` (`templates.ts:24`).
- **HTTP + one-shot auth recovery.** `client.ts` (`callOaApi`/`callZbsApi`) attaches the
  `appsecret_proof` HMAC and, on an auth-code response, invalidates the cache and retries once
  with a fresh token (`client.ts:94`). Under the target, that one-shot stays for the fast path,
  but *sustained* auth failure surfaces as a retryable `AppError` and the worker's backoff owns
  the longer recovery.
- **Error taxonomy — the exemplar.** `errors.ts` is the model the whole system's `AppError`
  taxonomy is built on ([`readme.md` §5.2](readme.md#52-domain-error-taxonomy-system-2-used-everywhere)).
  `ZaloApiError` carries `code` + a `ZaloErrorCategory`
  (`auth`/`rate_limit`/`quota`/`delivery`/`template`/`permission`/`payment`/`client`/`server`)
  and computes `isRetryable = rate_limit | server | auth` (`errors.ts:290`). The worker maps this
  into `AppError{ kind:"delivery"|"auth", code:<zalo code>, retryable:isRetryable }` and stores
  it verbatim in `last_error` — no flatten-to-`.message` (fixes ERR-4). Non-retryable categories
  (`quota`, `template`, `permission`, `payment`, `client`, most `delivery`) dead-letter on first
  occurrence; there is nothing to gain by resending an out-of-quota or bad-template message.
- **Geo note.** Per [`../operations/troubleshooting.md`](../operations/troubleshooting.md), Zalo Graph
  user-info lookups were geo-blocked (`-501`) from the former GCP host (non-Vietnam egress),
  while **ZNS/OA send and token refresh were not** — so delivery itself always worked from
  production; only identity lookup was degraded, which is System 5's concern, not this one.
  The current clinic-0 host has Vietnam egress, so the geo-block should no longer apply (not yet
  re-verified live).

## Inputs / Outputs

- **Inbound:** `outbox_messages` rows from Systems 3, 5, 6; the OA access token from
  `shared/zalo/auth.ts`; the `correlationId` threaded in via the row's `payload`/context.
- **Outbound:** ZBS/OA API calls to Zalo (the patient's phone); a `zalo_messages` audit row per
  attempt; `outbox_messages` status transitions; a dead-letter alert event to System 7 on
  permanent failure.

## Delivery semantics

- **At-least-once — and honestly so.** The intent is committed with the producer's state
  change, so a crash after commit but before send still leaves a `pending` row the worker will
  pick up. The trade-off of at-least-once is possible re-sends, and the design does not pretend
  otherwise: **the crash window between Zalo accepting the POST and the `status='sent'` commit
  can produce a duplicate send.** A worker that dies in that window leaves a `claimed` (later
  reaped to `pending`) row for a message the patient already received; the retry re-sends it.
- **Idempotency — what is proven vs. assumed.** `dedup_key` is `UNIQUE` and stable, so a
  re-enqueue inserts nothing and a re-claimed `sent` row is a no-op; the same key is handed to
  Zalo as a dedup hint. Two layers are ours and provable — the DB constraint and the `sent`
  short-circuit — and they close every duplicate path *except* the crash window above. The
  layer that would close it is Zalo's, and **Zalo-side dedup on `dedup_key` is UNVERIFIED —
  verify with a live test before relying on it (tracked as a Phase-2 task)**. Until then this
  system's claim is at-least-once with a small, bounded duplicate window — not exactly-once.
- **Backoff.** Bounded exponential with a ceiling on `attempts`, keyed on `AppError.retryable`
  only — never a blind retry, never an infinite one.
- **Dead-letter.** Exceeding the ceiling, or any non-retryable `AppError`, moves the row to
  `dead` and fires an event-driven alert. `dead` rows are inspectable and manually re-drivable.
- **Mute semantics.** `notifications_enabled` is **producer-side**: System 3 checks it before a
  row is ever enqueued. Flipping it off does **not** cancel rows already in the outbox —
  `pending` rows still deliver. This is deliberate: the switch gates the *creation* of new
  intents, while a committed intent is treated as owed to the patient. An operator who must
  stop in-flight rows does it explicitly (mark them `dead`), which leaves an audit trail.

Audit IDs this system closes: **DEL-2** (failed sends now retry + dead-letter), **DEL-5**
(send outcome decoupled from the audit write; every attempt logged), **DEL-7** (stable
`dedup_key` + `FOR UPDATE SKIP LOCKED` claim), **REQ-1** and **REQ-2** (request-path
fire-and-forget becomes an in-transaction outbox row), **ERR-4** (structured `AppError`
persisted as `last_error`), **CRAWL-3** (bounded backoff on retryable categories), and **OBS-6**
(dead-letter emits an event-driven alert instead of a daily aggregate poll).

## Stack

TypeScript (`strict`); Postgres for `outbox_messages` and `zalo_messages` (no broker — the
queue is a table, the worker a `setInterval`); the existing `shared/zalo/` HTTP layer
(OA + ZBS + OAuth) for the actual sends; `nodemailer` for dead-letter alerts, routed through
System 7 ([`observability.md`](observability.md)). No new external dependency — the outbox is
built entirely from primitives already in the stack.

## Current vs Target

| Today | Target |
|---|---|
| **Shipped 2026-07-23** — producers enqueue in-txn; `services/delivery/worker.ts` drains | Producers enqueue; one durable worker sends |
| **Shipped 2026-07-23** — outbox worker retries with backoff + dead-letters (DEL-2 resolved) | `attempts` + `next_attempt_at` + bounded backoff → `dead` + alert |
| **Shipped 2026-07-23** — intent written to outbox before send (DEL-5 resolved) | Every attempt logged; audit write decoupled from send outcome |
| **Shipped 2026-07-23** — worker persists structured `last_error{code,category,retryable}` (ERR-4 resolved) | Mapped to `AppError{kind,code,retryable}`, stored in `last_error` |
| **Shipped 2026-07-23** — booking confirm + admin notify enqueued in the booking txn (`index-api.ts:639`, REQ-1 resolved) | `outbox_messages` row written in the booking transaction |
| Contact/phone persistence fire-and-forget (`index-api.ts:240,497`, REQ-2) | Outbox row / await-with-record |
| `tracking_id: clinic_${Date.now()}` — no dedup (DEL-7) | Stable `dedup_key = type:id:stage`, `UNIQUE`, passed to Zalo |
| Auth retried once, no backoff; `-32` never retried (`client.ts:94`, CRAWL-3) | Exponential backoff keyed on `AppError.retryable` |
| In-memory lock; `SELECT` without `FOR UPDATE` (DEL-7) | Atomic `FOR UPDATE SKIP LOCKED` claim; safe under 2 instances |
| **Shipped 2026-07-23** — outbox dead-letter emits an alert on exhaustion (general daily-poll gap OBS-6 remains) | Dead-letter emits an event-driven alert (System 7) |
