# Local / LAN debug stack

**Status: CURRENT** · A dev-only, LAN-only Docker stack for exercising the whole
pipeline against an isolated `clinic_dev` database — with zero risk to production
or real patients. This is the "debug build": the **same release image** run with
`BUILD_MODE=debug`.

Files: [`docker-compose.dev.yml`](../../docker-compose.dev.yml),
[`.env.example`](../../.env.example) (the DEV OVERRIDES section).

## What it runs

`postgres` · `redis` · `nocodb` · `minio` · `backend-api` · `backend-scheduler`.

It deliberately **omits** `cloudflared`, `traefik` (no public exposure) and
`backup` / `autoheal` (not needed for a debug stack).

The two backend services reuse the existing Dockerfile **`dev` target**
(tsx + devDeps + full source) — no new Docker build target — with a per-service
command override (`npx tsx watch src/index-api.ts` / `src/index-scheduler.ts`).

## Safety properties (why this can't touch prod or a patient)

- **No public exposure.** No `cloudflared`, no `traefik`. Every published port
  binds `${LAN_BIND_ADDR:-127.0.0.1}` — loopback by default. Set `LAN_BIND_ADDR`
  to the host's LAN/Tailscale IP to reach it from other machines on the **local
  network only**. Never `0.0.0.0`.
- **Isolated DB.** `DB_NAME=clinic_dev` — never the prod `clinic`/`noco`.
- **Isolated storage.** Distinct compose project (`clinic-dev`), `*_dev` volumes,
  `*_dev` container names and a `./minio-data-dev` object dir — it cannot share or
  clobber the prod stack's data.
- **Notifications OFF.** No flag here or in the compose turns notifications on;
  the seed default (`settings.notifications_enabled=false`) stands.
- **Rerouted if ever on.** Because it runs `BUILD_MODE=debug` (honoured only
  because `NODE_ENV≠production` — see `backend/src/shared/config.ts`
  `deriveBuildMode`), any patient-bound send is **fully redirected** to the dev
  phone `0900000000` (`NOTIFY_OVERRIDE_PHONE`). Even a cloned-prod DB can be
  exercised without a message reaching a real patient. A release build ignores
  `BUILD_MODE` and every `NOTIFY_OVERRIDE_*` entirely.

## Run it

```bash
cp .env.example .env.dev                # then uncomment the DEV OVERRIDES block + fill creds
docker compose --env-file .env.dev -f docker-compose.dev.yml up -d
```

`--env-file .env.dev` feeds **both** the compose `${...}` substitutions (infra
creds: DB/MinIO/NocoDB) **and** the backend containers' `env_file`, so infra and
app creds stay in sync. `.env.dev` is gitignored — never commit real creds.

Reachable (loopback by default):

| Service | URL |
|---|---|
| backend-api | `http://127.0.0.1:3002/health` |
| backend-scheduler | `http://127.0.0.1:3001/health` |
| NocoDB | `http://127.0.0.1:8010` |
| MinIO S3 API / console | `http://127.0.0.1:9000` / `:9001` |
| Postgres | `127.0.0.1:5432` (db `clinic_dev`) |

## Limitations

- The `dev` target does **not** bundle Playwright/Chromium, so the browser
  crawler jobs will not run in this stack. Use the HTTP-only bootstrap
  (`npm run crawler -- --action=http-bootstrap`, stub S4) for ingestion —
  it also downloads patient images + attached files to MinIO over HTTP
  (`syncPatientFilesHttp`), so the MinIO round-trip is fully exercised without a
  browser.
- The health-report / digest crons stay OFF (`HEALTHCHECK_ENABLED` /
  `MONITOR_DIGEST_ENABLED` unset), so no email is scheduled or sent.
- Seed `clinic_dev` via `cd backend && cross-env DB_NAME=clinic_dev npm run db:init`,
  or restore a prod dump into it with the S3 restore script (guarded to refuse
  prod DB names).
