# Dev Stub / Debug-Build Harness Implementation Plan

> **For agentic workers:** each PR below is built by a fresh subagent (caveman full, TDD), reviewed by `cavecrew-reviewer`, validated (`tsc --noEmit` + unit) and merged to `dev` by the main thread. NEVER base on `master` (master auto-deploys to clinic-0 prod every 2 min).

**Goal:** A dev-only, LAN-only harness to exercise the whole pipeline (HTTP crawler from scratch → DB restored from a prod backup → fake-delete/idempotency test → notifications off or rerouted to a dev phone) without any risk to production or real patients.

**Architecture:** No separate "debug image". The release image already runs in dev — `NODE_ENV` only swaps env-file + log format and the DB layer is fully `DB_NAME`-parameterized. What we add is (1) a **build-mode enum** that hard-gates every debug/reroute setting off in release, (2) a LAN-only compose + `.env.dev`, (3) a restore-into-dev script, (4) an HTTP-only from-scratch crawl entrypoint.

**Tech Stack:** TypeScript (strict), Node 22 `process.loadEnvFile`, Postgres 16, Docker Compose, vitest, existing vietmis-http client.

## Global Constraints (every task inherits these)

- Env vars ONLY via `backend/src/shared/config.ts`. Never `process.env` elsewhere.
- Strict TS: no `any` without a comment, no `as X` on external/DB data, explicit return types on exports.
- PRs base `dev`. One PR = one subagent. Main thread: `tsc --noEmit` + unit + reviewer gate + merge only.
- `cd backend && npx tsc --noEmit` and `npm test` must pass before merge.

---

## THE SAFETY CONTRACT (build-mode enum) — read before touching S1

The user's rule, verbatim intent: *production/release build ignores every debug/reroute setting even if the env var is present; only a debug build honors notification-routing flags; all user-affecting systems (notifications) stay OFF by default.*

Concrete rules the code MUST enforce:

1. `config.app.buildMode: "release" | "debug"`, derived so that **`NODE_ENV=production` FORCES `"release"` regardless of any `BUILD_MODE` env**. Only when `NODE_ENV≠production` is `BUILD_MODE` honored (default still `"release"` — debug is strictly opt-in).
2. All debug-routing config (`config.debug.*`) is `null` whenever `buildMode==="release"` — the env vars are not even read. So a stray `NOTIFY_OVERRIDE_PHONE` in a prod env is **inert**.
3. Notifications default OFF is unchanged (seed `enabled=false`) — no new "force notifications on" flag is ever added.
4. Reroute semantics: in a debug build with an override set, an outbound recipient is **fully redirected** to the override destination (override channels replace the patient's real `zaloId`/`phone`; unset override channel → `null`, i.e. that channel is not sent). This guarantees a cloned-prod DB cannot leak a real send.

---

## PR breakdown (5 PRs, serial unless noted)

### S1a — config foundation + pure route helper (SAFETY-CRITICAL, inert)

**Files:**
- Modify: `backend/src/shared/config.ts`
- Create: `backend/src/shared/notify-route.ts`
- Test: `backend/tests/unit/shared/notify-route.test.ts`, `backend/tests/unit/shared/config-buildmode.test.ts`

**Changes:**
1. `config.ts` env loader: add `const _envFileOptional = process.env["ENV_FILE_OPTIONAL"] === "1";` and change the throw guard to `else if (!_isProd && !_envFileOptional)`. Lets a dev CONTAINER (vars injected by compose, no `.env.dev` file on disk) boot instead of throwing.
2. `config.ts` build mode:
   ```ts
   const _buildMode: "release" | "debug" =
     _isProd ? "release"
             : (optional("BUILD_MODE", "release") === "debug" ? "debug" : "release");
   const _isDebugBuild = _buildMode === "debug";
   ```
   Add to `app`: `buildMode: _buildMode`, `isDebugBuild: _isDebugBuild`.
3. `config.ts` debug block (env read ONLY when debug — else null):
   ```ts
   debug: {
     notifyOverrideZaloId: _isDebugBuild ? (process.env["NOTIFY_OVERRIDE_ZALO_ID"]?.trim() || null) : null,
     notifyOverridePhone:  _isDebugBuild ? (process.env["NOTIFY_OVERRIDE_PHONE"]?.trim()  || null) : null,
     notifyOverrideEmail:  _isDebugBuild ? (process.env["NOTIFY_OVERRIDE_EMAIL"]?.trim()  || null) : null,
   },
   ```
4. `notify-route.ts` — pure, no config import (overrides passed as args so it's unit-testable):
   ```ts
   export interface RouteDest { zaloId?: string | null; phone?: string | null; }
   export interface RouteOverride { zaloId: string | null; phone: string | null; }
   /** Debug reroute: if ANY override channel is set, replace the whole destination
    *  with the override (unset override channel → null → not sent). Else pass through. */
   export function routeRecipient(orig: RouteDest, override: RouteOverride): RouteDest {
     if (override.zaloId || override.phone) return { zaloId: override.zaloId, phone: override.phone };
     return orig;
   }
   ```

**Tests (must include):**
- `NODE_ENV=production` + `BUILD_MODE=debug` + `NOTIFY_OVERRIDE_PHONE=x` → `buildMode==="release"`, all `config.debug.*` null. (The core safety assertion. Set env via `vi.stubEnv` and re-import config in isolation, or test the pure derivation extracted into a helper.)
- no `BUILD_MODE` → `"release"`.
- `NODE_ENV=development` + `BUILD_MODE=debug` + overrides set → overrides present.
- `routeRecipient`: override set → fully redirected; no override → passthrough; only-phone override → `{zaloId:null, phone:X}`.

Helper stays UNUSED this PR (no behavior change) → tight review.

### S1b — wire routeRecipient into every outbound send site

**Files (all Modify):**
- `backend/src/services/workflows/handle-prescription-delivery.ts` (recipient resolve ~line 120)
- `backend/src/services/workflows/handle-return-reminder.ts`
- `backend/src/services/workflows/handle-post-checkup.ts`
- `backend/src/shared/db/booking.ts` (patient scheduleConfirm recipient)
- `backend/src/shared/zalo/admin-notify.ts` (admin fan-out destinations)
- Tests alongside each (or one representative test per module).

**Change:** after resolving the real recipient, pass it through
`routeRecipient(orig, { zaloId: config.debug.notifyOverrideZaloId, phone: config.debug.notifyOverridePhone })`
before building the outbox payload / dedup key. **Dedup keys must stay derived from the STABLE aggregate id (prescription_code / appointment id / uid), NOT the rerouted phone** — rerouting must not change idempotency. In release, overrides are null → passthrough → zero behavior change (assert this in a test).

### S2 — LAN-only dev compose + `.env.example.dev`

**Files:**
- Create: `docker-compose.dev.yml`, `.env.example.dev`
- Modify: `.gitignore` (ensure `.env.dev` ignored), `docs/operations/` (a short "local dev stack" doc or a section)

**Change:** compose with postgres, redis, nocodb, minio, backend-api, backend-scheduler. **Omit `cloudflared` + `traefik`.** Publish ports bound to LAN (`${LAN_BIND_ADDR}` — the hook already exists in prod compose ~line 47). Container env: `NODE_ENV=development`, `BUILD_MODE=debug`, `ENV_FILE_OPTIONAL=1`, `DB_NAME=clinic_dev`, notifications left OFF (seed default), `NOTIFY_OVERRIDE_PHONE=0900000000`, `HEALTHCHECK_ALERT_EMAIL=you@example.com`. `.env.example.dev` documents every flag. NOTE: reuse the release image build targets — do NOT invent a new Docker target. Verify against `Dockerfile` (has `dev`/`production-*` targets) + `docker-compose.prod.yml` how `backend-*` are built; pick the appropriate existing target.

### S3 — restore-into-dev script

**Files:**
- Create: `infra/db/restore-into-dev.sh` (or `backend/scripts/…` + npm script — match repo convention), doc section in `docs/operations/backup-restore.md`.

**Change:** wrap the already-documented rehearsal procedure (`backup-restore.md:137`): locate the newest dump (local `./backups/postgres/daily/` or `r2:clinic-backups/db/daily/`), `gunzip | psql` into the local dev Postgres under `DB_NAME=clinic_dev`. **Guard: refuse to run if the target DB name is `clinic` or `noco` (prod names) — dev-only.** Create the `clinic_api` reader role if absent (restore expects it). Idempotent re-run OK.

### S4 — HTTP prescription-drain bootstrap ("crawl from beginning", HTTP-only)

**Files:**
- Modify: `backend/src/services/crawler/index.ts` (new `--action=http-bootstrap`), possibly a new `backend/src/services/crawler/http-bootstrap.ts`.
- Test: crawler-project test (may need HTTP fixtures).

**Change:** using `createVietmisClient()` (HTTP, browser-free): drain the prescription list via existing `scanPrescriptionListPages`/`collectPrescriptionList`, collect the patient codes carried on each row, then for each: `getPatientProfile(code)` + `getPrescriptionDetail` over HTTP → hand to the existing db-sync upserts (same path the incremental refresh uses, so dedup/idempotency identical). Skip browser-only bits (scout enumeration, image/file downloads) — document that limitation. Wire as `npm run crawler -- --action=http-bootstrap`.

---

## Execution order & concurrency

Serial: **S1a → S1b** (S1b consumes the S1a helper). Then **S2** (needs the `BUILD_MODE`/`ENV_FILE_OPTIONAL` from S1a). **S3** and **S4** touch disjoint files (scripts vs crawler) and may run concurrently with `isolation: "worktree"` once S1a/S1b are merged. Main thread merges each to `dev` after reviewer-clean + green validation.

## Self-review checklist (main thread, before each merge)

- Safety contract held: release build ignores `BUILD_MODE=debug` under `NODE_ENV=production`; `config.debug.*` null in release. (S1a test proves it.)
- No dedup-key derived from a rerouted phone (S1b).
- No new Docker build target; LAN compose omits cloudflared+traefik (S2).
- Restore script refuses prod DB names (S3).
- HTTP bootstrap reuses the same db-sync upserts as the incremental path (S4).
