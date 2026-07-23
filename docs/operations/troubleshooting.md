---
name: troubleshooting
description: Known production gotchas, weird-but-intentional behavior, and "is this a bug?" FAQ for the clinic-backend stack.
---

# Troubleshooting / FAQ

> Status: CURRENT — verified 2026-07-21. On failure behavior, this doc wins.

Known issues, deliberate trust trade-offs, and platform quirks that have caught contributors off-guard. Read this before chasing a bug that matches one of these signatures.

---

## Zalo Graph API returns `error=-501` from production

> **Host-identity update (2026-07-21):** this entry was written for a former production host
> whose egress was outside Vietnam (retired 2026-07-21). The current production host
> (reached via `ssh clinic-0`) has Vietnam-based egress, so the `-501` geo-block should no
> longer trigger — but this has not been re-verified live, and `/appointments` deliberately
> stays in soft-auth mode either way (see next entry). Keep this entry: it explains the
> historical signature and what to check if the host ever moves to non-Vietnam egress again.

**Symptom**

```
[zalo] Zalo Graph API response body {"body":"{\"error\":-501,\"message\":\"Personal information is limited due to IP address not inside Vietnam: <server's egress IP>\"}"}
[api]  Zalo token verification failed {...}
```

…on every call to `verifyZaloToken` / `fetchPhoneNumberFromZalo`.

**Cause — geographic, not auth**

The former production host's egress IP was outside Vietnam. Zalo restricts personal-info Graph endpoints (`graph.zalo.me/v2.0/me`, `graph.zalo.me/v2.0/me/info`) to Vietnam-egress traffic. The token, app secret, and `appsecret_proof` are all correct — the request is just being geo-blocked.

**Which APIs are affected**

| Endpoint | Geo-locked? |
|---|---|
| `graph.zalo.me/v2.0/me` (user profile) | YES |
| `graph.zalo.me/v2.0/me/info` (phone resolve) | YES |
| `openapi.zalo.me/v3.0/oa/...` (OA send) | NO |
| `business.openapi.zalo.me/message/template` (ZNS) | NO |
| `oauth.zaloapp.com/v4/oa/access_token` (token refresh) | NO |

Confirmed empirically 2026-05-08: `clinic_backend_scheduler` on that host successfully sent ZNS template `565519` while the same container's Graph API calls returned -501.

**Fix / workaround**

- Long-term: route Zalo Graph calls through a Vietnam-egress (proxy / VPN / relay).
- Short-term: design around it. Anything that only needs to *send* (ZNS, OA messages, token refresh) works as-is. Anything that needs Graph user data must accept null/missing fields gracefully (see [`/appointments` soft-auth](#api-v1-appointments-runs-in-soft-auth-mode-no-zalo-verification)).

**Don't waste time** debugging this as a token, app-secret, or signature problem. It's the IP.

---

## `/api/v1/appointments` runs in soft-auth mode (no Zalo verification)

**Symptom**

You read `backend/src/index-api.ts` and notice `/api/v1/appointments` uses `softZaloIdentify` instead of `requireZaloAuth`. Rows in `miniapp_appointments` have `zalo_user_id` values like `unverified:abc123…` or `anon:01HZ…`.

**This is intentional, not a bug.**

**What soft-auth does**

```
softZaloIdentify
├── never calls graph.zalo.me
├── never returns 401
├── Bearer token present → zalo_user_id = "unverified:<sha256(token)/32>"
│                          (stable per session, used as upsert dedup key)
└── Bearer token absent  → zalo_user_id = "anon:<uuidv7>"
                           (per-request, no dedup)
```

Trust model on this endpoint:
- `appointmentLimiter` — 5 req / 15 min per IP — is the only volume guard.
- Body validation runs (name, symptoms, scheduledAt required; phone optional).
- Per-UID daily cap (5/day) still applies under whatever synthetic ID was assigned.
- The ZNS schedule-confirm send always uses the phone path (`zaloId: null`) because we never have a verified Zalo UID.

**Why**

The former production host was geo-blocked from `graph.zalo.me` (see above). Operator decision on 2026-05-08: bookings must land regardless. Verbatim: *"allow anyone to call appointments API endpoints, much less security checks that I accept."* The decision stands on the current production host — do not restore strict auth without an explicit operator call, even though the geo-block itself should be gone.

**How to apply**

- Don't "fix" the missing Zalo verification on `/api/v1/appointments` — it was removed deliberately.
- `unverified:` / `anon:` rows in `miniapp_appointments` are expected, not corruption.
- `/api/v1/zalo/profile` still uses `requireZaloAuth` and still calls Graph (degrades to null fields under -501) — that endpoint is **not** in soft-auth mode.
- If/when the egress IP is fixed, restore strict verification by swapping `softZaloIdentify` back to `requireZaloAuth` on `/appointments`.

---

## "Booking complete" UI but no row in `miniapp_appointments`

**Symptom**

A user reports the mini app showed the booking-complete dialog, the row landed in the Google Sheet, but no row appears in the DB.

**Cause — partial-success masking in the mini app**

`miniapp/src/utils/api.ts` `submitAppointment()` POSTs to Google Sheet AND backend in parallel and treats *partial success* as success:

```ts
const [sheetOk, backendOk] = await Promise.all([
  settleWithTimeout(postToGoogleSheet(payload), SUBMIT_TIMEOUT_MS),
  settleWithTimeout(postToBackend(payload, accessToken), SUBMIT_TIMEOUT_MS),
]);
if (!sheetOk && !backendOk) throw …;  // only fails if BOTH die
```

If the sheet write succeeds but the backend POST fails (401, 500, network error, timeout), the UI silently shows "complete" while the DB has no row. Operators report this as "the mini app didn't call the API" — but the call **did** happen, it just got a non-2xx response.

**Why this exists**

Designed pre-prod to keep bookings landing in the sheet (the original system) even while the backend was unstable. The trade-off — silent backend failure — was deliberate.

**How to apply**

- "Sheet has the booking, DB does not" → check `backend-api` logs for the actual POST response. The request was sent.
- A user-facing "complete" dialog does not prove the backend wrote a row.
- If/when the sheet path is retired, also flip `submitAppointment` to throw on `!backendOk` so failures surface in the UI.

---

## `npx tsx src/scripts/...` and `npm run …` fail inside production containers

**Symptom**

```
docker exec clinic_backend_scheduler npx tsx src/scripts/zalo-zbs-template.ts ...
→ Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/app/src/scripts/zalo-zbs-template.ts'
```

**Cause**

The production backend containers (`clinic_backend_api`, `clinic_backend_scheduler`, `clinic_backend_zalo`) are built from production Dockerfile targets that copy only the compiled output:

```
/app
├── config/
├── dist/             ← compiled JS, including dist/scripts/*.js
├── logs/
├── node_modules/     ← production deps only — no tsx, no devDependencies
├── package.json
└── package-lock.json
```

There is **no `/app/src/`**. The `npm run …` shortcuts in `backend/package.json` invoke `tsx` against TypeScript source — both are missing in prod.

**Fix**

Use compiled JS with plain `node`:

```bash
docker exec clinic_backend_scheduler node /app/dist/scripts/zalo-zbs-template.js --action=send --phone=... --template=...
```

For ad-hoc work that needs source, run locally (`cd backend && npm run …`) against prod DB / secrets via SSH tunnel — don't try to make `tsx` work in the container.

---

## "Stale postgres backup" / wrong backup directory

**Symptom**

You go looking for the latest pg_dump and find what looks like an outdated tree.

**Cause**

The backup container writes daily dumps to a host **bind-mount**, not the `clinic-backend_backup_data` Docker volume. The volume name is misleading — that volume holds an old partial dataset and should be ignored.

**Authoritative path on the host:**

`<repo-checkout>/backups/postgres/daily/YYYYMMDD/{clinic,noco}.sql.gz`

(On earlier host installs this lived under a different deploy user's home directory, e.g.
`/home/deploy/clinic-backend/backups/...` — same relative layout.)

**Cadence:** nightly 23:00 VN time.
**Sizes (typical):** clinic.sql.gz ~2.5 MB, noco.sql.gz ~80 KB.

**Listing tip**

When scanning a backup tree for "the most recent" file, sort by mtime or by the YYYYMMDD prefix in the directory name — `find … | head` produces alphabetical order and silently truncates the newest entries.

```bash
ls -d 2026* | sort | tail -5             # latest by name
find /backups -type f -printf '%T+ %p\n' | sort -r | head
```

---

## Other deliberate deviations from older docs

- **No more `clinic_test`-only gating for Zalo work.** AGENTS.md still says "Phase 2 — all Zalo work uses `clinic_test` until validated"; that gate is no longer in effect. Production runs against `clinic`. `clinic_test` is for integration tests only.
- **Authentik / OIDC / forward-auth removed** from `docker-compose.prod.yml` (~2026-04-09). The OIDC vars in `.env.production` are residue — do not wire them up (they are no longer in `.env.example`).
- **`backend-zalo` is built but disabled** behind `profiles: [disabled]` in compose. The OA webhook isn't live.
- **Schedule changes (cron expressions) are redeploy-only** — no DB override path. Notification on/off and work hours stay live-editable in NocoDB.

If a doc you're reading contradicts the above, prefer this file and `CLAUDE.md`.
