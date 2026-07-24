---
name: security-attack-surface
description: Current-state security posture for clinic-backend — the real public attack surface (NocoDB, MinIO, backend-api), the controls already enforced in the repo, secrets/rotation mechanics, PII surfaces, and the hardening an operator must still do in a cloud console. Grounds must-fix M7 (critical) + M4 (high).
---

# Security — Attack Surface & Hardening (current state)

> Status: CURRENT — verified 2026-07-22 against `docker-compose.prod.yml`,
> `docs/operations/deploy.md`, `backend/src/services/db-sync/minio.ts`,
> `backend/src/index-api.ts` (via [../services/backend-api.md](../services/backend-api.md)),
> `miniapp/src/utils/api.ts`, and `.sops.yaml`.
>
> **This documents the real current state.** Every hardening item is explicitly labelled
> **RECOMMENDATION** / **operator TODO** and is **NOT implemented** — do not read a
> recommendation as a control that exists. Tracked in [`../dev/must-fix.md`](../dev/must-fix.md)
> M7 (critical, phase G) and M4 (high). On infra facts, [`../operations/deploy.md`](../operations/deploy.md)
> still wins.

One clinic's full patient dataset (demographics, prescriptions, images, symptoms) lives
behind this stack. The threat model that matters most is **unauthenticated internet
access to that data**, not sophisticated attackers — most of the exposure below is
reachable by anyone who knows a hostname.

---

## Summary — where it stands

| Surface | Public? | Control today | Status |
|---|---|---|---|
| NocoDB (`nocodb.DOMAIN`) — full patient DB grid | Yes, open internet | Single shared admin login | ⚠ **UNHARDENED** — recommend Cloudflare Access / IP allowlist |
| MinIO S3 (`s3.DOMAIN`) — patient images | Yes, open internet | Bucket is **public-read by code** (`s3:GetObject` for `*`) | ⚠ **PUBLIC BY DESIGN** — recommend review |
| backend-api (`nocodb.DOMAIN/miniapp/*`) | Yes, open internet | Zalo Bearer + `appsecret_proof`; soft-auth on `/appointments`; rate limits; least-priv DB user | ✅ Controls in place (see caveats) |
| MinIO console (`:9001`) | No — not routed | Traefik label commented out | ✅ Internal only |
| backend-scheduler | No public route | prodnet-internal only | ✅ Internal only |
| Postgres / NocoDB `:8010` / MinIO `:9000` admin ports | No (loopback/Tailscale) | Bound to `LAN_BIND_ADDR` (default `127.0.0.1`) | ✅ Not public *if bind addr is loopback/Tailscale* |
| Traefik dashboard (`:8080`) | No — SSH tunnel only | basic-auth `TRAEFIK_DASHBOARD_AUTH` | ✅ Not routed |
| Google Sheet dual-write of bookings | Third party (Google) | None — plaintext POST from mini app | ⚠ **PII LEAK SURFACE** — needs retention decision (M4) |

---

## 1. NocoDB — the full patient DB on the public internet

**Fact.** `nocodb.${DOMAIN}` routes (Cloudflare Tunnel → Traefik → NocoDB) straight to the
NocoDB data-grid UI, which is a live editor over the `clinic` Postgres database — every
patient row, prescription, phone number, and symptom. The **only** thing between the
public internet and that data is one NocoDB login (`ADMIN_USER` / `ADMIN_PASSWORD`).
`NC_INVITE_ONLY_SIGNUP=true` blocks self-signup, so there is no second factor, no IP
restriction, and no network-layer gate — password strength is the entire perimeter.

This is [`../dev/must-fix.md`](../dev/must-fix.md) **M7 (critical)**: "NocoDB = the full
patient DB on the public internet behind one password."

> **RECOMMENDATION (operator TODO — cloud console, out of repo scope).**
> Put `nocodb.${DOMAIN}` behind **Cloudflare Access** (free on the Zero Trust plan already in
> use for the tunnel — no new container, no new host software). A Cloudflare Access policy
> in front of the hostname forces an identity check (email OTP / Google login / allowed
> email list) *before* the request ever reaches Traefik, so an anonymous hit to the NocoDB
> grid is rejected at Cloudflare's edge.
> - Scope the Access application to the NocoDB path only; the mini-app API lives on the
>   same hostname at `/miniapp/*` and **must stay public** (the Zalo mini app is
>   unauthenticated at the network layer) — carve `/miniapp/*` out of the Access policy or
>   apply Access to a NocoDB-only bypass rule. Verify the carve-out after enabling.
> - **Alternative** if Access is undesirable: a Cloudflare WAF IP-allowlist rule limiting
>   `nocodb.${DOMAIN}` (minus `/miniapp/*`) to the clinic + operator IPs.
> This requires the Cloudflare dashboard and is **not** expressible in this repo. It is
> **not done** — do not treat this section as an implemented control.

---

## 2. MinIO S3 — patient images are anonymously readable

**Fact.** `s3.${DOMAIN}` routes to the MinIO **S3 API** (port 9000) on the public
internet. The MinIO **console** (9001) is *not* routed (its Traefik label is commented
out in `docker-compose.prod.yml`), so the admin UI is not exposed — but the object API is.

**The bucket is public-read, and that is set by application code, not a console
mistake.** `backend/src/services/db-sync/minio.ts` → `ensureBucket()` unconditionally
applies this policy on every run (it runs on scheduler boot and `db:init`):

```json
{ "Effect": "Allow", "Principal": { "AWS": ["*"] },
  "Action": ["s3:GetObject"], "Resource": ["arn:aws:s3:::<bucket>/*"] }
```

So **any anonymous request to `https://s3.${DOMAIN}/<bucket>/<object-key>` returns the
object** — patient scan/photo images. The comment in the code explains why (NocoDB and
browsers render attachment URLs directly and would otherwise 403), so this is deliberate,
not accidental. Two mitigating nuances, neither of which makes it private:

- The policy grants `s3:GetObject` only, **not** `s3:ListBucket` — there is no anonymous
  *directory listing*; an attacker needs the object key.
- But object keys are **derived from vietmis patient codes** and are therefore predictable
  / enumerable — "you need the key" is weak protection when keys follow a pattern.

> **RECOMMENDATION (operator TODO — partly repo, partly console).**
> Decide whether patient images may be anonymously readable at all. Options, cheapest first:
> - **Keep public but review**: confirm in the MinIO console exactly which buckets carry a
>   public-read policy and that no bucket beyond the intended patient-images bucket is
>   exposed; confirm `s3.${DOMAIN}` serves only that bucket. Document the accepted risk.
> - **Lock down**: drop the public-read policy and serve images through a
>   signed-URL / authenticated path instead. This is a **code + infra change** (it touches
>   `minio.ts` and how NocoDB/mini-app fetch attachments) and is out of scope for this
>   doc — flagged here as the correct long-term fix.
> Whichever path is chosen, the current state (anonymous `GetObject` on predictable keys)
> should be an explicit, recorded decision — today it is an undocumented default.

---

## 3. backend-api — the controls that *are* in place

The public API (`nocodb.${DOMAIN}/miniapp/*` → `backend-api`) is the one internet-facing
surface with real, code-enforced controls. Full contract:
[`../services/backend-api.md`](../services/backend-api.md). Security-relevant summary:

- **Zalo token auth on the profile endpoint.** `POST /api/v1/zalo/profile` runs
  `requireZaloAuth`: it validates the caller's `Authorization: Bearer <token>` against the
  Zalo Graph API (`graph.zalo.me/v2.0/me`), sending an `appsecret_proof` header —
  HMAC-SHA256 of the access token keyed by `ZALO_SECRET_KEY`. A forged or expired token
  gets `401`.
- **`POST /api/v1/appointments` is intentionally soft-auth** (`softZaloIdentify`): it never
  calls Graph and never returns `401`. This is a **deliberate operator decision**
  (2026-05-08, made under the GCP-era Zalo `-501` geo-block), not an oversight — do not
  "fix" it to strict auth. Compensating controls on that endpoint: a **5 requests / 15 min
  per-IP** rate limit, explicit body validation (regex + length), a `16 kb` JSON body cap,
  and a per-UID daily cap. Rationale:
  [`../operations/troubleshooting.md`](../operations/troubleshooting.md)
  § "`/api/v1/appointments` runs in soft-auth mode".
- **Rate limiting** (`express-rate-limit`): appointments 5 / 15 min / IP; `/zalo/profile`
  60 / 15 min / IP.
- **Least-privilege DB user.** The container connects as `clinic_api`, which has SELECT on
  all tables but INSERT/UPDATE only on `miniapp_appointments` and `zalo_contacts` (+ INSERT
  on `zalo_messages`). A SQL-injection or logic bug in the API cannot write patient/
  prescription tables — the grant simply isn't there. (The scheduler, by contrast, runs as
  the DB owner `clinic_user`.)
- **CORS is `*`.** The API allows any origin (`GET/POST/OPTIONS`). Acceptable for a public,
  read-mostly clinic-info API with no cookie/session auth, but noted here so it is not
  mistaken for an access control.

Note (2026-07 update): a booking's confirmation ZNS + admin-notify are **enqueued to
`outbox_messages` in the same transaction** as the appointment row (Invariant 7); the `201`
returns only after COMMIT and the delivery worker sends them with retry/backoff/dead-letter
(F2). The earlier fire-and-forget reliability gap (audit REQ-1) is closed — kept here so this
section is not read as still-open.

---

## 4. Secrets & rotation

**Mechanism (factual — matches [`../../CLAUDE.md`](../../CLAUDE.md) and
[`../operations/deploy.md`](../operations/deploy.md)).** Production secrets are committed
to the repo **encrypted** as `secrets.production.env` using **SOPS + age**. Recipients
(the age public keys that can decrypt) are pinned in `.sops.yaml`:

| Recipient | Holder |
|---|---|
| `age1dj6…sth3esh` | dev box |
| `age1q3z…9ghlz` | prod host (current) |
| `age1c08…x75jf` | legacy prod host (retired) |
| `age1062…v9xjm` | legacy prod host (retired, VM stopped) |

Only a machine holding one of those age **private** keys can decrypt. On the prod host the
deploy pipeline **never writes a plaintext secrets file**: `make prod-deploy` wraps Compose
in `sops exec-env secrets.production.env '<cmd>'`, which decrypts in-memory and injects the
values into the child process environment for the duration of that command only. Compose
consumes them for `${VAR}` interpolation and for the null-valued `environment:` pass-through
keys (the `x-backend-env` anchor in `docker-compose.prod.yml`). The old
`make secrets-decrypt` → `.env.production` → `env_file:` flow was removed — a plaintext
secrets file at rest on the host was an unnecessary exposure. `auto-deploy.sh` also
`rm -f .env.production` on every run to purge any stale file left by the old flow.

**Who rotates:** the operator (holder of the dev-box age key). There is **no automated
rotation and no rotation schedule today** — that absence is part of must-fix M7 ("no
secrets-rotation policy").

**What lives in there and how to rotate each:**

| Secret | Used for | Rotation note |
|---|---|---|
| `DB_PASSWORD` | Postgres owner `clinic_user` | Not just an env edit — must `ALTER USER … PASSWORD` in Postgres to match, then redeploy. |
| `DB_API_PASSWORD` | `clinic_api` DB user | Same: `ALTER USER clinic_api …` then redeploy. |
| `ADMIN_USER` / `ADMIN_PASSWORD` | **Shared** — NocoDB admin login **and** MinIO root (`MINIO_ROOT_*`) | ⚠ One credential guards two systems; rotating means updating both. See note below. |
| `NC_AUTH_JWT_SECRET` | NocoDB session-token signing | Rotating invalidates existing NocoDB sessions. |
| `ZALO_SECRET_KEY` | Zalo app secret (`appsecret_proof` HMAC) | Regenerated in the **Zalo developer console** first (out of repo), then updated here. |
| `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | Cloudflare R2 backup upload (object-scoped token) | Regenerated in the **Cloudflare dashboard**, then updated here. |
| `CF_TUNNEL_TOKEN` | Cloudflare Tunnel connector | Regenerated in Cloudflare Zero Trust. |
| `TRAEFIK_DASHBOARD_AUTH` | Traefik dashboard basic-auth | `htpasswd`-generated; escape `$`→`$$`. |
| `NC_SMTP_*` | NocoDB invite email + healthcheck alerts | Provider-issued. |
| Zalo access/refresh tokens (`./.secrets/`) | Zalo OA sends | **Not in SOPS** — file-based on the host; the scheduler is the sole writer. If lost, re-auth with `npm run zalo:auth`. |

**Rotation mechanics (the SOPS flow):**

1. `make secrets-edit` — opens `secrets.production.env` in `$EDITOR` decrypted, re-encrypts
   on save. (Or edit plaintext `.env.production` then `make secrets-encrypt` then
   `rm .env.production` — never leave the plaintext lying around.)
2. Commit the updated **encrypted** `secrets.production.env` and push to `master`
   (docs/config PRs base `dev`; a real secret rotation is a prod change → `master`).
3. Auto-deploy (the `clinic-deploy.timer`, every 2 min) pulls and runs `make prod-deploy`,
   which injects the new secret in-memory via `sops exec-env` — the new secret is live.
4. For stateful services (Postgres roles, NocoDB/MinIO admin), the env value alone is not
   enough — the underlying service's stored credential must be changed to match (see table).

**Rotating / revoking an age key** (e.g. decommission a host, or the dev box is
compromised): remove the retired recipient line from `.sops.yaml`, then
`sops updatekeys secrets.production.env` to re-encrypt to the new recipient set, and
commit. Removing a key means that machine can no longer decrypt — do this when a host is
retired. (The two legacy prod-host recipients above are still listed; pruning them is a
reasonable low-risk cleanup.)

> **RECOMMENDATION.** Split `ADMIN_USER`/`ADMIN_PASSWORD` so NocoDB and MinIO no longer
> share one credential (a leak of either currently yields both), and establish a rotation
> cadence — at minimum, rotate immediately on personnel change or suspected compromise.
> Both are operator decisions, not yet policy.

---

## 5. PII surfaces — where patient data physically sits

| Surface | Data | Exposure |
|---|---|---|
| Postgres `clinic` DB | Everything — demographics, phone, prescriptions, symptoms | Not public directly; reachable via NocoDB (§1) and the backup copies. |
| MinIO patient-images bucket | Patient images/scans | **Anonymously readable** on predictable keys (§2). |
| NocoDB grid (`nocodb.DOMAIN`) | Live editor over the whole DB | One password on the public internet (§1). |
| Postgres backups | Full DB dumps | Local `<repo>/backups/` + Cloudflare **R2** (dedicated backup bucket). R2 token is object-scoped. |
| **Google Sheet booking dual-write** | Every booking: name, phone, symptoms, address, extra notes | **Present in current code** — see below. |

### Google Sheet dual-write — CONFIRMED PRESENT

This is real and live, not hypothetical. `miniapp/src/utils/api.ts` →
`submitAppointment()` POSTs each appointment to **both** the backend **and** a Google Apps
Script webhook in parallel (`postToGoogleSheet()`), and treats *partial* success as
success:

```ts
const [sheetOk, backendOk] = await Promise.all([
  settleWithTimeout(postToGoogleSheet(payload), SUBMIT_TIMEOUT_MS),
  settleWithTimeout(postToBackend(payload, accessToken), SUBMIT_TIMEOUT_MS),
]);
if (!sheetOk && !backendOk) throw …;   // only fails if BOTH die
```

The payload (`AppointmentPayload` in `miniapp/src/utils/api-contract.ts`) is the full
booking PII: `name`, `symptoms` (health information), `scheduledAt`, and optional `phone`,
`address`, `additionalHelp`. The destination is a hardcoded `script.google.com/macros/...`
Apps Script URL. Patient data therefore leaves the controlled stack to a third-party
Google document on **every booking**, with **no retention policy, no access control
documented, and no rotation of the webhook URL**.

Today this is discussed only as a *UX bug* — "Booking complete UI but no row" partial-
success masking in [`../operations/troubleshooting.md`](../operations/troubleshooting.md).
As a **data-governance** matter it is [`../dev/must-fix.md`](../dev/must-fix.md) **M4
(high)**: no retention/PII policy for the sheet.

> **RECOMMENDATION (operator decision).** Make an explicit retention/PII decision on the
> Google Sheet: who can access it, how long bookings are kept, and whether the dual-write
> is still needed now that the backend DB is the system of record. If it is retired, also
> flip `submitAppointment` to throw on `!backendOk` so backend failures stop being masked
> (troubleshooting.md notes the same). If it is kept, restrict the sheet's sharing and
> record the retention rule in [`../operations/data-retention.md`](../operations/data-retention.md).

---

## 6. What the repo already enforces (recap — do not re-litigate these)

These are **in place today**, verifiable in the repo:

- No inbound firewall holes: Cloudflare Tunnel dials **out**; the host needs no public
  inbound port for app traffic. Admin ports (Postgres/NocoDB/MinIO) bind `LAN_BIND_ADDR`
  (default `127.0.0.1`, set to the Tailscale IP for LAN admin) — **never** `0.0.0.0` on a
  public-IP host (compose comments enforce this).
- TLS terminated at Cloudflare; MinIO **console** and the Traefik dashboard are not
  publicly routed; `backend-scheduler` has no public route.
- backend-api runs as least-privilege `clinic_api`; writes are rate-limited and body-size
  capped; profile auth verifies Zalo tokens with `appsecret_proof`.
- Secrets are encrypted at rest in git (SOPS + age); plaintext `.env.production` is never
  committed **and never written to disk on the host** — `make prod-deploy` injects them
  in-memory via `sops exec-env`; the prod host is pull-only (cannot push back).
- Zalo refresh-token single-writer invariant (`ZALO_CAN_REFRESH_TOKENS=true` only on the
  scheduler) prevents token burn — a reliability/secret-safety control.

---

## 7. Out-of-repo actions required (operator TODO)

These **cannot** be done in this repo — they need a cloud console — and none of them are
done. Listed most-impactful first:

1. **Cloudflare Access (or WAF IP-allowlist) in front of NocoDB** (`nocodb.${DOMAIN}`, minus
   `/miniapp/*`). Cloudflare Zero Trust dashboard. Closes M7's headline exposure. *(§1)*
2. **MinIO bucket-policy review** in the MinIO console: confirm which buckets are
   public-read, confirm `s3.${DOMAIN}` serves only the intended patient-images bucket, and record an
   accept-or-lock-down decision. *(§2)*
3. **Google Sheet retention/PII decision**: restrict sharing on the booking sheet, set a
   retention rule, and decide whether to keep the dual-write. *(§5, M4)*
4. **Secrets hygiene**: split the shared NocoDB/MinIO `ADMIN_*` credential, prune retired
   age recipients for retired legacy hosts from `.sops.yaml`, and set a rotation cadence. *(§4)*
5. **R2 backup token** — the upload leg was **fixed 2026-07-21** (object-scoped token; see
   [`../operations/deploy.md`](../operations/deploy.md) § "Where the backups live"), so this
   is **not broken**. The remaining action is periodic **review/rotation** of that token in
   the Cloudflare dashboard, not a fix.

> Anything above marked RECOMMENDATION / operator TODO is **not implemented**. This document
> is a threat-model and action list, not evidence that the hardening exists.
