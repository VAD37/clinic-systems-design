---
name: backend-api-service
description: Service contract for the public read-only API serving the Zalo mini app — routes, middleware, auth, caching, and DB access patterns.
---

# Backend API Service

> Status: CURRENT — verified 2026-07-21 against `backend/src/index-api.ts`

Public HTTP API for the Zalo mini app. Runs as `backend-api` Docker container (`production-api` target).
Served at `nocodb.DOMAIN/miniapp/*` — shares hostname with NocoDB via Traefik PathPrefix routing.

---

## Role

Serve clinic data and accept appointment submissions from the Zalo mini app. This is the only internet-facing backend service — at `nocodb.DOMAIN/miniapp/*` (there is no `api.DOMAIN`; that route never shipped).

This container also hosts the **health report/alert cron**, which runs every ~15 min (`HEALTHCHECK_CRON`, `*/15 * * * *`); the separate daily business digest runs at `0 0 * * *` UTC (= 07:00 VN) — see [Healthcheck](#healthcheck-runs-inside-this-container).

---

## Entrypoint

`backend/src/index-api.ts`

---

## Routes

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/health` | None | `{ ok: true, mode: "api" }` |
| `GET` | `/health/report` | None (internal — not routed via Traefik, reachable only on `prodnet`/the host) | Consolidated health board: every container's liveness + crawler/zalo/daily-report status. 200 healthy / 503 when anything is `down` |
| `GET` | `/api/v1/clinic` | None | Public clinic config (name, address, phone, hours) |
| `GET` | `/api/v1/clinic/hours` | None | Parsed weekly schedule + date-range overrides ([contract](#clinic-hours-contract)) |
| `POST` | `/api/v1/zalo/profile` | Zalo Bearer token (`requireZaloAuth`) | Returns user profile (id, name, phone, avatarUrl); resolves + caches phone if `phoneToken` provided |
| `POST` | `/api/v1/appointments` | **Soft-auth** (`softZaloIdentify` — never 401s, never calls Graph) | Submit appointment from mini app |

---

## Middleware stack

Applied in order:

1. **CORS** — allows `*` origin, `GET/POST/OPTIONS`, `Content-Type` + `Authorization` headers
2. **Preflight** — `OPTIONS *` returns 204 immediately
3. **JSON parser** — `express.json({ limit: "16kb" })`
4. **Rate limiter (appointments)** — `express-rate-limit`, **5 req / 15 min per IP** (`appointmentLimiter`)
5. **Rate limiter (zalo/profile)** — `express-rate-limit`, 60 req / 15 min per IP
6. **Zalo auth** (zalo/profile only) — `requireZaloAuth` middleware validates Bearer token against Zalo Graph API. `/api/v1/appointments` deliberately uses `softZaloIdentify` instead — see below

---

## Authentication — Zalo token verification

`POST /api/v1/zalo/profile` requires a valid Zalo access token (`requireZaloAuth`).

`POST /api/v1/appointments` does **not** — it runs in **soft-auth mode** (`softZaloIdentify`):
never calls `graph.zalo.me`, never returns 401. A Bearer token present yields
`zalo_user_id = "unverified:<sha256(token)/32>"` (first 32 hex chars; stable per session, used as the upsert
dedup key); token absent yields `"anon:<uuidv7>"` (per-request). This is a **deliberate
operator decision** (2026-05-08, made under the GCP-era `-501` geo-block) — do not "fix"
it back to strict auth. Guards that remain on the endpoint: the 5/15-min IP limiter, body
validation, and a per-UID daily cap. Full rationale:
[`../operations/troubleshooting.md`](../operations/troubleshooting.md)
§ "`/api/v1/appointments` runs in soft-auth mode".

`requireZaloAuth` flow:
1. Mini app calls Zalo SDK `getAccessToken()` → gets short-lived token
2. Mini app sends `Authorization: Bearer <token>` in the request header
3. `requireZaloAuth` middleware calls `verifyZaloToken()` → hits `https://graph.zalo.me/v2.0/me`
4. Zalo API requires `appsecret_proof` header: HMAC-SHA256 of the access token using `ZALO_SECRET_KEY`
5. On success: attaches `zaloProfile`, `zaloUserId`, `zaloName` to `res.locals`; upserts contact in background; calls `next()`
6. On failure: returns `401 { ok: false, error: "Invalid or expired token" }`

Implementation: `backend/src/services/zalo/verify-token.ts`

---

## Zalo profile endpoint — `POST /api/v1/zalo/profile`

Replaces the old `/api/v1/zalo/user` + `/api/v1/zalo/phone` split. Called by the mini app on every page load to register/refresh the user and resolve their phone in one round-trip.

**Request:**
```
Authorization: Bearer <accessToken>
Content-Type: application/json
Body: { "phoneToken"?: string }
```

- `phoneToken` — one-time token from `getPhoneNumber()` Zalo SDK call. Omit when relying on cached phone.

**Response:**
```json
{ "ok": true, "data": { "id": "...", "name": "...", "phone": "0900000000", "avatarUrl": "..." } }
```

**Phone normalization:** `+84XXXXXXXXX` → `0XXXXXXXXX` applied before storing in `zalo_contacts` and before returning. Client-side normalization in `api.ts` acts as a safety net.

**Logic:**
1. `requireZaloAuth` verifies token, upserts contact row, sets `res.locals.zaloProfile`
2. If `phoneToken` provided: calls Zalo Graph API (`/v2.0/me/info`) → normalizes → persists (fire-and-forget)
3. If no `phoneToken`: reads cached phone from `zalo_contacts`
4. Returns `{ id, name, phone, avatarUrl }` — phone is `null` when unavailable

**Rate limit:** 60 req / 15 min per IP (`zaloProfileLimiter`)

---

## Input validation (appointments)

Explicit regex + length validation on request body:

| Field | Type | Required | Constraint |
|---|---|---|---|
| `name` | string | Yes | Non-empty, max 200 chars |
| `symptoms` | string | Yes | Non-empty, max 2000 chars |
| `scheduledAt` | string | Yes | ISO 8601 timestamptz (`YYYY-MM-DDTHH:mm:ss+07:00`) |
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

Production DB user: `clinic_api` — SELECT on all tables; INSERT + UPDATE on `zalo_contacts` and `miniapp_appointments`.

---

## Redis caching

Optional — degrades gracefully if Redis is unavailable.

- Cache key: `clinic:config:v2`
- TTL: 300 seconds (5 minutes)
- On Redis error: logs warning, continues serving from Postgres
- Library: `ioredis` with `lazyConnect: false`, `maxRetriesPerRequest: 1`

---

## Healthcheck runs inside this container

The daily health report (`backend/src/services/healthcheck/`) is wired in
`index-api.ts` — **not** in the scheduler — so it can observe the scheduler/crawler from
outside (the 33-day wedge failure mode the scheduler could not self-report):

- Health report/alert cron runs every ~15 min (`HEALTHCHECK_CRON`, `*/15 * * * *`), gated
  by `HEALTHCHECK_ENABLED` — **defaults `false`** in `docker-compose.prod.yml`; set it in
  `.env.production` to turn the cron on. The `0 0 * * *` UTC (= 07:00 VN) cron is the
  separate daily business digest.
- `GET /health/report` serves the same snapshot on demand (200 healthy / 503 down).
- Manual run: `make prod-healthcheck-now` (append `--force-email` to smoke-test SMTP).
- Full contract: [healthcheck.md](healthcheck.md).

---

## Testing

No dedicated vitest project and no endpoint-level tests today — the API surface is
covered indirectly:

- `npm test` (project `unit`) — shared helpers the API uses (`tests/unit/shared/`:
  phone normalization, admin-notify, timeouts).
- `npm run test:integration` (project `integration`) — DB paths against `clinic_test`
  (global setup `tests/setup/setup-db.ts`).
- Healthcheck module tests live in `tests/unit/healthcheck/` + `tests/integration/healthcheck/`;
  see [healthcheck.md](healthcheck.md).
- Prod smoke: `curl https://nocodb.<domain>/miniapp/health` → 200, then `/health/report` from
  the host.

---

## Healthy run looks like

Steady state is quiet: boot logs `Redis connected` + `Clinic public API running on port
3002` (+ `daily health report scheduled` when `HEALTHCHECK_ENABLED=true`), then one
info line per booking:

```
INFO [api] Appointment submitted {"id":"...","zalo_user_id":"unverified:...","scheduled_at":"...","confirmation_id":4}
```

GET traffic logs nothing on success. Expected warns in normal operation: `Redis error —
operating without cache` (degraded, still serving), `Zalo verification skipped (IP
block)` (historical GCP signature). `Failed to send schedule confirm` / `Failed to
notify admins` errors mean the booking row **was** saved but the fire-and-forget
follow-ups failed (audit REQ-1). Rows per booking: one `miniapp_appointments` upsert
(+ `zalo_messages` when the confirm ZNS succeeds). Redis holds `clinic:config:v2`
(TTL 300 s) after any clinic-data GET.

## Validate

Dev — no dedicated vitest project; covered indirectly (see Testing above):

```bash
cd backend && npm test                      # unit: shared helpers the API uses
cd backend && npm run test:integration      # DB paths against clinic_test
```

Prod — [`../operations/verification.md`](../operations/verification.md) steps 3, 7, 8, 10:

```bash
curl -s https://nocodb.<domain>/miniapp/health                   # {"ok":true,"mode":"api"}
docker exec clinic_backend_api node -e \
  "fetch('http://localhost:3002/health/report').then(r=>r.text()).then(console.log)"   # healthy:true
```

---

## Docker

- **Target:** `production-api` (Alpine, no Chromium)
- **Port:** 3002 (configurable via `PORT_API`)
- **Container:** `clinic_backend_api`
- **Public route:** `nocodb.DOMAIN/miniapp/*` → Traefik strips `/miniapp` → port 3002
- **Depends on:** `db` (healthy), `redis` (healthy)

---

## Env vars

Read from `shared/config.ts` (standard DB + Redis vars). Key additions:

| Var | Used by |
|---|---|
| `REDIS_URL` | Redis connection string (`redis://redis:6379`) |
| `DB_API_PASSWORD` | Password for `clinic_api` DB user |
| `ZALO_SECRET_KEY` | HMAC key for Zalo `appsecret_proof` |

---

## DB table — `miniapp_appointments`

| Column | Type | Notes |
|---|---|---|
| `id` | uuid (v7) | Primary key, generated server-side |
| `zalo_user_id` | text | OA-scoped user ID — `getUserInfo().id` from the Mini App SDK, verified via access token. Used for ZNS / ZBS sends. Not the same as `getUserID()` which is mini-app-only. |
| `zalo_name` | text | Nullable — from Zalo profile |
| `name` | text | Patient-provided name |
| `phone` | text | Nullable |
| `address` | text | Nullable |
| `symptoms` | text | Required |
| `scheduled_at` | timestamptz | Combined appointment date + time as submitted (VN `+07:00`); VN-day bucketing via `AT TIME ZONE 'Asia/Ho_Chi_Minh'` |
| `additional_help` | text | Nullable |
| `confirmation_id` | integer | Daily sequential number per appointment date (1, 2, 3…), assigned by the insert CTE; preserved on same-day rebooking upsert |
| `created_at` | timestamptz | Default `now()` |

(Older versions of this doc listed `appointment_date date` + `appointment_time time`
columns — those do not exist; `scheduled_at` replaced them. See
[`../operations/conventions.md`](../operations/conventions.md) for the timestamp policy.)

---

## Clinic hours contract

Shared between backend-api and Zalo mini app frontend. Backend types live in `backend/src/shared/schema.ts`. Frontend types live in `miniapp/src/utils/schedule.ts`. Both define identical `WorkingHours`, `DayHours`, and `ClinicHoursOverride` types — keep them in sync when changing the contract.

Frontend validation lives in `miniapp/src/utils/api.ts` (`parseClinicHoursResponse`).

### `GET /api/v1/clinic/hours` response

```typescript
// Response envelope
type ClinicHoursResponse = {
  ok: true;
  data: {
    working_hours: WorkingHours;              // null if DB data is missing or corrupted
    clinic_hours_override: ClinicHoursOverride[];  // [] if missing or corrupted
  };
};

// Regular weekly schedule — "HH:MM" 24-hour times
type DayHours = { open: string; close: string } | null;  // null = closed

type WorkingHours = {
  mon: DayHours; tue: DayHours; wed: DayHours; thu: DayHours;
  fri: DayHours; sat: DayHours; sun: DayHours;
};

// Date-range override — closures or modified hours
type ClinicHoursOverride = {
  from:    string;          // "YYYY-MM-DD"
  to:      string;          // "YYYY-MM-DD"
  reason:  string;          // shown to users
  open?:   string | null;   // "HH:MM" — null/omitted = fully closed
  close?:  string | null;   // "HH:MM" — null/omitted = fully closed
};
```

### Validation

Backend validates DB data before returning — corrupted values become `null` / `[]` with a server-side warning log. Frontend validates and normalizes the response in `toClinicConfigOrDefault()` before use — falls back to `DEFAULT_CLINIC_CONFIG` on any mismatch.

### Example response

```json
{
  "ok": true,
  "data": {
    "working_hours": {
      "mon": { "open": "16:30", "close": "19:00" },
      "tue": { "open": "16:30", "close": "19:00" },
      "wed": { "open": "16:30", "close": "19:00" },
      "thu": { "open": "16:30", "close": "19:00" },
      "fri": { "open": "16:30", "close": "19:00" },
      "sat": { "open": "09:00", "close": "12:00" },
      "sun": null
    },
    "clinic_hours_override": [
      {
        "from": "2026-05-01",
        "to": "2026-05-03",
        "reason": "Nghỉ cuối tuần",
        "open": null,
        "close": null
      }
    ]
  }
}
```

---

## File map

| File | Purpose |
|---|---|
| `backend/src/index-api.ts` | Express app, routes, middleware, DB/Redis setup, phone normalization |
| `backend/src/services/zalo/verify-token.ts` | Zalo token → Graph API verification |
| `backend/src/services/zalo/resolve-phone.ts` | `fetchPhoneNumberFromZalo` — Zalo Graph API phone lookup |
| `backend/src/shared/schema.ts` | `MiniAppAppointment`, `MiniAppProfileRequest`, `MiniAppProfileResponse`, `ClinicHoursResponse` types |
| `backend/src/db/schema.sql` | `miniapp_appointments` table DDL |
| `miniapp/src/utils/schedule.ts` | Frontend `WorkingHours`, `ClinicHoursOverride`, `ClinicConfig` types + slot generation |
| `miniapp/src/utils/api.ts` | Frontend API calls — `fetchUserProfile`, `normalizeVietnamesePhone`, `submitAppointment`, `fetchClinicConfig` |
| `miniapp/src/utils/api-contract.ts` | Frontend endpoint constants, DTOs (`ZaloProfileData`, `AppointmentPayload`), and runtime response validation |
