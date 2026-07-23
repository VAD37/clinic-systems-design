---
name: design-public-api
description: System 5 — the public Express API for the Zalo mini app: clinic data, bookings, and profile/auth, with fail-open trust degradation and durable side-effects.
---

# System 5 — Public API

> Status: TARGET-DESIGN (design of record, not current state)

**Read after [`readme.md`](readme.md) and [`data-and-contracts.md`](data-and-contracts.md).**

## Role

System 5 is the only publicly reachable service: the Express backend for the Zalo mini app,
running as the `backend-api` container behind Traefik behind the Cloudflare Tunnel (System 8,
[`platform-and-deploy.md`](platform-and-deploy.md)). It serves read-mostly clinic data and
accepts two writes — a booking and a profile touch. Its defining constraint is that the host
is **geo-blocked from `graph.zalo.me`**, so it cannot assume Zalo identity verification will
succeed. The design answer is the readme's first principle applied to the request path:
**fail-open when trust degrades, fail-loud on the record.** A booking must land even when the
API cannot prove who the patient is; the uncertainty is made *observable*, never fatal.

The API is deliberately thin. It owns no schedules, no state machine, and no outbound
delivery. Anything it needs to happen "later" (a confirmation ZNS, an admin notify, a contact
cache write) becomes a durable intent handed to System 4 — it never sends from the request
path itself.

## Domain (what it owns)

- The public HTTP surface: clinic config reads, `hours`, profile, appointments.
- DB user `clinic_api` — least privilege: `SELECT` on all tables, `INSERT`/`UPDATE` only on
  `zalo_contacts` and `miniapp_appointments`. It is *structurally incapable* of writing the
  workflow, event, or scrape tables.
- Two `pg` pools by intent: **read** (`max 5`) for GETs, **write** (`max 3`) for the two
  POSTs — so a burst of writes can't starve reads.
- The Redis clinic-config cache (TTL 300 s), and its Postgres fallback.
- The per-request Zalo *identity decision* (verified / unverified / anonymous) — not identity
  storage, which lives in System 2.

It does **not** own: outbound messaging (System 4), clinic-config truth (System 2 tables
edited via NocoDB), or the ZNS templates (System 4's contract).

## Endpoints

| Method + path | Auth | Rate limit | Purpose |
|---|---|---|---|
| `GET /health` | none | — | Liveness for autoheal / Traefik. |
| `GET /health/report` | internal | — | Consolidated board across dimensions; `200` all-ok, `503` any `down` (System 7). |
| `GET /api/v1/clinic` | none | — | Cached public clinic config (Redis → Postgres fallback). |
| `GET /api/v1/clinic/hours` | none | — | Working hours + overrides, **schema-on-read** validated (`index-api.ts:435`). |
| `POST /api/v1/zalo/profile` | `requireZaloAuth` (`:222`) | `zaloProfileLimiter` 60/15 min (`:173`) | Mini-app-open profile touch; upserts the `zalo_contacts` cache row. |
| `POST /api/v1/appointments` | `softZaloIdentify` (`:271`) | `appointmentLimiter` 5/15 min (`:164`) | Booking submission; upsert into `miniapp_appointments`. |

`express.json({ limit: "16kb" })` (`:197`), `trust proxy 1` (Traefik is one hop, `:158`),
CORS `*` (the mini app is served from a Zalo origin the API can't enumerate).

## Auth & trust model

Two middlewares encode two different trust postures — the distinction is intentional and must
be preserved.

- **`requireZaloAuth`** (`:222`, on `/zalo/profile`) verifies the Bearer token against the
  Zalo Graph API using `appsecret_proof` (HMAC-SHA256). Three outcomes:
  1. Verified → real `ZaloUserId`, `zaloVerified=true`.
  2. **IP-block `-501`** (the geo-block) → it *synthesizes* a stable pseudo-identity
     `unverified:<sha256(token)/32>` (`:215`) and continues **degraded** (`zaloVerified=false`,
     null profile fields). This is the fail-open branch.
  3. Any other Graph failure → `401`.
- **`softZaloIdentify`** (`:271`, on `/appointments`) **never** calls Graph and **never**
  `401`s. Token present → the same stable `unverified:…` id (per session); token absent →
  `anon:<uuidv7>` (per request, no dedup). Bookings therefore always have *an* id to key on.

This is a **deliberate operator decision** (2026-05-08, see
[`../operations/troubleshooting.md`](../operations/troubleshooting.md)): *"allow anyone to call the
appointments API… much less security checks."* Bookings must not be lost to a verification
outage. Do **not** re-add strict auth to `/appointments`; the correct restore path is swapping
`softZaloIdentify` back to `requireZaloAuth` only once the egress IP is un-blocked. `unverified:`
/ `anon:` rows in `miniapp_appointments` are **expected data, not corruption**. The target does
not remove this degradation — it makes it *legible*: the trust level is a field on the record and
a metric, so operators can see how many bookings landed unverified.

## Inputs

Request-body validation here is already the codebase's exemplar and is **kept**:

- `validateAppointmentBody` (`:314`) — `name`, `symptoms`, `scheduledAt` required; `phone`
  optional; regex + length checks, no external validation library on the write path.
- `isWorkingHours` (`:297`) / `isClinicHoursOverride` (`:303`) — **parse-unknown-then-narrow**
  type guards over DB JSONB before it is served (`:435`), exactly the parse-at-boundary rule
  from [`data-and-contracts.md`](data-and-contracts.md).
- VN phone normalization to the branded `Phone` shape (`:362`).
- Per-UID **daily cap of 5 bookings** (`:341`), enforced under whatever (real or synthetic) id
  the request carries.

## Outputs

- **Reads** return `{ ok: true, data }`. `/clinic` serves from Redis, falling back to Postgres
  when the cache is cold or unavailable — `connectRedis` sets `redis=null` on error (`:85`), so
  a Redis outage degrades to direct DB reads rather than a `500`.
- **Booking write** is an upsert: a CTE computes the next per-date `confirmation_id`, then
  `ON CONFLICT (zalo_user_id, date) DO UPDATE` (`:567`) makes a re-submit for the same day
  idempotent (fields updated, confirmation number preserved). Response is `201` with the
  confirmation id.
- **Durable side-effects (shipped 2026-07-23).** The booking-confirmation send and admin notify
  are no longer fire-and-forget: they are **`OutboundMessage` envelopes written as
  `outbox_messages` rows inside the same transaction as the appointment insert** (`index-api.ts:639`)
  ([`readme.md` §5.4](readme.md#54-transactional-outbox-system-4)); System 4
  ([`delivery-and-outbox.md`](delivery-and-outbox.md)) claims and delivers them at-least-once
  with backoff and dead-lettering. The confirm send stays on the **phone path** (`zaloId: null`)
  because soft-auth never yields a verified UID — that is correct, not a bug. Likewise the
  `zalo_contacts` upsert becomes an outbox intent or an awaited-and-recorded write.

## Data contracts & types

All shapes come from the canonical contracts in the readme — this system defines none of its
own:

- **Branded ids** ([`readme.md` §5.1](readme.md#51-branded-identifiers-system-2)): the
  synthetic `unverified:`/`anon:` values are minted through the `ZaloUserId` constructor;
  `Phone` is produced by the normalizer, never a bare string.
- **`AppError` / `Result<T>`** ([`readme.md` §5.2](readme.md#52-domain-error-taxonomy-system-2-used-everywhere)):
  Graph, Redis, and pg faults map into the taxonomy instead of the current `String(err)`.
- **Message envelope** ([`readme.md` §5.5](readme.md#55-message-envelope-systems-3456--zalo)):
  the confirm and admin-notify become `OutboundMessage` values handed to System 4.
- **Correlation** ([`readme.md` §5.6](readme.md#56-structured-log--correlation-system-7)): a
  `correlationId` is generated per HTTP request and threaded through the outbox row and every log
  line.

## Failure handling

Defects this system closes (IDs from [`../dev/audit.md`](../dev/audit.md)):

- **REQ-1 (S1)** — confirmation + admin notify are `void…catch(log)` fired *after*
  `res.status(201)` (`:620`, `:634`): the client is told "success" while the message can fail
  silently. **Fix:** enqueue the outbox row in the booking transaction; delivery is System 4's
  problem, and its outcome is recorded.
- **REQ-2 (S3)** — contact/phone persistence is fire-and-forget (`:240`, `:497`). **Fix:**
  outbox, or await-and-record.
- **DATA-3 (S2)** — the Zalo Graph profile is cast wholesale, `JSON.parse … as ZaloGraphProfile`
  with only `.error` checked (`verify-token.ts:54`), and that unvalidated `id` flows into
  `miniapp_appointments.zalo_user_id`. **Fix:** `parseZaloProfile(unknown)` (System 2) before it
  becomes an identifier.
- **DATA-4 (S3)** — the Redis cache blob is `JSON.parse(raw) as ClinicPublicData` (`:119`),
  unvalidated, with a silent `catch { return null }` (`:120`). **Fix:** validate on read; a
  poison entry is treated as a **cache miss and logged**, not a silent typed lie.
- **OBS-3 (S2)** — logging is unstructured `String(err)`. **Fix:** per-request `correlationId`
  and structured JSON logs (System 7,
  [`observability.md`](observability.md)).

**Deliberate trade-offs — kept, not "fixed"** (see
[`../operations/troubleshooting.md`](../operations/troubleshooting.md)): `/appointments` soft-auth; the `-501`
degrade returning null profile fields; the mini app treating partial success (Sheet **or**
backend) as success. The design's contribution is not to remove these but to make each one
**observable** — a trust field on the booking, a `degraded` counter on profile verification, and
a durable record of every intended side-effect — so a green board never masks a fail-open.

## Stack

`express`, `express-rate-limit`, `ioredis`, `pg` (two pools), the Zalo Graph API (soft
dependency — the service functions without it). Postgres and Redis from System 2. Fronted by
Traefik and the Cloudflare Tunnel (System 8). New shared additions consumed here: `zod`
boundary schemas (System 2) and structured logging (System 7).

## Current vs Target

| Today | Target |
|---|---|
| **Shipped 2026-07-23** — confirm + admin notify enqueued as `outbox_messages` in the booking txn (`index-api.ts:639`, REQ-1 resolved) | `outbox_messages` row in the booking transaction; System 4 delivers |
| Contact/phone writes fire-and-forget (REQ-2) | Outbox intent or await-and-record |
| Graph profile `as ZaloGraphProfile`, only `.error` checked (DATA-3) | `parseZaloProfile(unknown)` before it becomes a `ZaloUserId` |
| Redis blob `as ClinicPublicData` + silent `catch{return null}` (DATA-4) | Validate on read; poison → miss + log |
| Unstructured `String(err)` logs (OBS-3) | Structured JSON + per-request `correlationId` |
| Trust degradation invisible (soft-auth, `-501`) | Degradation kept but recorded as a field + metric |
| Bare-string ids, `Phone`/`ZaloUserId` as `string` | Branded ids via smart constructors (§5.1) |

**Deliberate deviations preserved:** `/appointments` soft-auth, `-501` null-field degrade,
mini-app partial-success masking. **Defects removed:** REQ-1, REQ-2, DATA-3, DATA-4, OBS-3.
