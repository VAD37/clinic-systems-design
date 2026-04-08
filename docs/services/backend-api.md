---
name: backend-api-service
description: Service contract for the public read-only API serving the Zalo mini app — routes, middleware, auth, caching, and DB access patterns.
---

# Backend API Service

Public HTTP API for the Zalo mini app. Runs as `backend-api` Docker container (`production-api` target).
Served at `pk.DOMAIN/miniapp/*` — shares hostname with NocoDB via Traefik PathPrefix routing.

---

## Role

Serve clinic data and accept appointment submissions from the Zalo mini app. This is the only internet-facing backend service (via `pkapi.DOMAIN`).

---

## Entrypoint

`backend/src/index-api.ts`

---

## Routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/health` | None | `{ ok: true, mode: "api" }` |
| `GET` | `/api/v1/clinic` | None | Public clinic config (name, address, phone, hours) |
| `POST` | `/api/v1/appointments` | Zalo Bearer token | Submit appointment from mini app |

---

## Middleware stack

Applied in order:

1. **CORS** — allows `*` origin, `GET/POST/OPTIONS`, `Content-Type` + `Authorization` headers
2. **Preflight** — `OPTIONS *` returns 204 immediately
3. **JSON parser** — `express.json({ limit: "16kb" })`
4. **Rate limiter** (appointments only) — `express-rate-limit`, 15 requests per 15-min window per IP
5. **Zalo auth** (appointments only) — `requireZaloAuth` middleware validates Bearer token against Zalo Graph API

---

## Authentication — Zalo token verification

Appointment submission requires a valid Zalo access token.

Flow:
1. Mini app calls Zalo SDK `getAccessToken()` → gets short-lived token
2. Mini app sends `Authorization: Bearer <token>` to `POST /api/v1/appointments`
3. `requireZaloAuth` middleware calls `verifyZaloToken()` → hits `https://graph.zalo.me/v2.0/me`
4. Zalo API requires `appsecret_proof` header: HMAC-SHA256 of the access token using `ZALO_SECRET_KEY`
5. On success: attaches `zaloUserId` + `zaloName` to `res.locals`, calls `next()`
6. On failure: returns `401 { ok: false, error: "Invalid or expired token" }`

Implementation: `backend/src/services/zalo/verify-token.ts`

---

## Input validation (appointments)

Explicit regex + length validation on request body:

| Field | Type | Required | Constraint |
|---|---|---|---|
| `name` | string | Yes | Non-empty, max 200 chars |
| `symptoms` | string | Yes | Non-empty, max 2000 chars |
| `date` | string | Yes | `YYYY-MM-DD` format |
| `time` | string | Yes | `HH:MM` (24h) format |
| `phone` | string | No | — |
| `address` | string | No | — |
| `additionalHelp` | string | No | — |

Returns `400 { ok: false, error: "<field> ..." }` on validation failure.

---

## Database access

Two separate Postgres connection pools:

| Pool | Max connections | Purpose |
|---|---|---|
| `db` (read) | 5 | `GET /api/v1/clinic` — SELECT from `clinic_config` |
| `dbWrite` (write) | 3 | `POST /api/v1/appointments` — INSERT into `miniapp_appointments` |

Production DB user: `clinic_reader` (overridden in `docker-compose.prod.yml` environment).
Write pool uses the same user in current config — future: separate write user.

---

## Redis caching

Optional — degrades gracefully if Redis is unavailable.

- Cache key: `clinic:config:v2`
- TTL: 300 seconds (5 minutes)
- On Redis error: logs warning, continues serving from Postgres
- Library: `ioredis` with `lazyConnect: false`, `maxRetriesPerRequest: 1`

---

## Docker

- **Target:** `production-api` (Alpine, no Chromium)
- **Port:** 3002 (configurable via `PORT_API`)
- **Container:** `clinic_backend_api`
- **Public route:** `pk.DOMAIN/miniapp/*` → Traefik strips `/miniapp` → port 3002
- **Depends on:** `db` (healthy), `redis` (healthy)

---

## Env vars

Read from `shared/config.ts` (standard DB + Redis vars). Key additions:

| Var | Used by |
|---|---|
| `REDIS_URL` | Redis connection string (`redis://redis:6379`) |
| `DB_API_PASSWORD` | Password for `clinic_reader` DB user |
| `ZALO_SECRET_KEY` | HMAC key for Zalo `appsecret_proof` |

---

## DB table — `miniapp_appointments`

| Column | Type | Notes |
|---|---|---|
| `id` | uuid (v7) | Primary key, generated server-side |
| `zalo_user_id` | text | From Zalo token verification |
| `zalo_name` | text | Nullable — from Zalo profile |
| `name` | text | Patient-provided name |
| `phone` | text | Nullable |
| `address` | text | Nullable |
| `symptoms` | text | Required |
| `appointment_date` | date | `YYYY-MM-DD` |
| `appointment_time` | time | `HH:MM` |
| `additional_help` | text | Nullable |
| `created_at` | timestamptz | Default `now()` |

---

## File map

| File | Purpose |
|---|---|
| `backend/src/index-api.ts` | Express app, routes, middleware, DB/Redis setup |
| `backend/src/services/zalo/verify-token.ts` | Zalo token → Graph API verification |
| `backend/src/shared/schema.ts` | `MiniAppAppointment`, `MiniAppAppointmentInsert`, `ZaloGraphProfile` types |
| `backend/src/db/schema.sql` | `miniapp_appointments` table DDL |
