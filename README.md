# Clinic Backend

Backend + mini-app for **Phòng Khám Cơ Xương Khớp**, a small musculoskeletal clinic in
HCMC. It scrapes the clinic's existing medical-records SaaS (vietmis.vn), keeps a clean
copy in Postgres, and drives an automated patient-messaging cycle over Zalo
(prescription-ready → return reminder → post-checkup follow-up). Nurses manage everything
through a NocoDB spreadsheet UI; patients book through a Zalo mini app.

---

## Why this exists (read me first)

> *This is a **learning project**. Backend + frontend maintenance for a small clinic,
> deliberately built around **domain-oriented service boundaries** and a
> **distributed-systems patterns** playbook (transactional outbox, reconciler, single-writer
> invariants, idempotency). It is **overkill for a clinic with only ~10 patients a day** — on
> purpose.*

The clinic's real load is tiny. A cron job and a quick TS script would run it. Instead this repo treats a small, real, production problem as a sandbox for the patterns you'd reach for at 1000× the scale:

| Pattern | Where it lives | Why it's "too much" here |
|---|---|---|
| **Domain-oriented service boundaries** | `backend/src/services/*` — pure crawler, pure db-sync, a single bridge, workflow state machine, Zalo client (see [boundary rules](AGENTS.md)) | Enforced as convention, compiler can't; overkill for one developer |
| **Transactional outbox + durable delivery worker** | `services/delivery`, `outbox_messages` | Guarantees exactly-one message per stage across crashes — for ~10 msgs/day |
| **Reconciler / watermark** re-derives missing work from DB state | `services/delivery/reconciler.ts` | Self-heals a pipeline that rarely breaks |
| **Layered watchdogs** (wall-clock guard → in-mem lock → stale-recovery → liveness → autoheal → external dead-man's-switch) | [`architecture/overview.md`](docs/architecture/overview.md) § Watchdog layers | Five layers to restart a single-host container |
| **Single-writer invariant, idempotency, claim leases** | Zalo token refresh, `UNIQUE(workflow_id, prescription_code, event_type)` | Distributed-systems hygiene on a one-instance deployment |
| **Target-state system design docs** | [`docs/design/`](docs/design/) — 8 "systems" | A design-of-record for software that fits in one head |

The value isn't the clinic — it's a **fully-documented, deployed, load-bearing system**
small enough to reason about end-to-end, where every over-engineering decision is written
down (including the ones that later bit us — see
[`troubleshooting.md`](docs/operations/troubleshooting.md) and
[`must-fix.md`](docs/dev/must-fix.md)).

---

## Architecture at a glance

One codebase (`backend/`), three entrypoints, one host behind a Cloudflare Tunnel.

| Container | Entrypoint | Role |
|---|---|---|
| `backend-api` | `src/index-api.ts` | Public mini-app API (clinic data, appointments) + daily health report. Redis 5-min cache → Postgres fallback, Zalo token auth, rate-limited writes. |
| `backend-scheduler` | `src/index-scheduler.ts` | All cron jobs + Playwright crawler + **sole** Zalo token writer. |
| `backend-zalo` | `src/index-zalo.ts` | Inbound OA webhook — built but disabled in prod. |

**Data flow — vietmis → patient notification:** crawler scrapes vietmis → `db-sync` writes
Postgres/MinIO → scheduler detects a new prescription → creates a `patient_workflow_event`
→ workflow handler (gated by `notifications_enabled`) → outbox → Zalo ZBS send.

**Data flow — mini-app booking:** Zalo mini app → Cloudflare Tunnel → Traefik → `backend-api`
→ Postgres `miniapp_appointments` + a Zalo confirmation **enqueued to `outbox_messages` in the same transaction** (durable; the delivery worker sends it).

Full diagrams, cron table, and load-bearing invariants:
[`docs/architecture/overview.md`](docs/architecture/overview.md).

Infra: Postgres 16 · Redis 7 · NocoDB (nurse UI) · MinIO (images/files) · Traefik ·
cloudflared · nightly `pg_dump` → local + Cloudflare R2 · autoheal.

---

## Navigate the repo

Docs are the source of truth — **read them before source**. Precedence when docs disagree:
operations/ wins on infra facts, `troubleshooting.md` wins on failure behavior,
`design/` is target-state and **never** current-state.

| Start here | For |
|---|---|
| [`CLAUDE.md`](CLAUDE.md) / [`AGENTS.md`](AGENTS.md) | The contract: commands, conventions, current-state overrides, service boundaries |
| [`docs/README.md`](docs/README.md) | Index of every doc with a status badge (CURRENT / TARGET-DESIGN / HISTORICAL / STALE) |
| [`docs/architecture/overview.md`](docs/architecture/overview.md) | Current-state architecture: containers, the cron jobs + outbox workers, watchdogs, invariants |
| [`docs/services/<name>.md`](docs/services/) | Per-service contract (role, API, file map, testing) before touching that service |
| [`docs/operations/`](docs/operations/) | Operator truth: `deploy.md`, `verification.md`, `runbook.md`, `backup-restore.md`, `troubleshooting.md` |
| [`docs/design/`](docs/design/) | Target-state system design (aspirational, not what's running) |
| [`docs/dev/standards.md`](docs/dev/standards.md) | TypeScript rules + TDD mandate |

```
backend/     TypeScript service — the product (crawler, scheduler, api, workflows, db-sync, zalo)
miniapp/     Vite frontend for the Zalo mini app (separate package.json)
docs/        All documentation (see index above)
infra/       DB init SQL, backup container (cron + rclone → R2), docker-proxy
Makefile     Infra-only: Docker compose orchestration + SOPS secrets
docker-compose.prod.yml   Production stack
.env.example              Single env template (see Configure)
```

---

## Infrastructure requirements

**To run production** (all on one Linux host — a Raspberry Pi 5 / small VM is enough):

- Docker + Docker Compose
- [SOPS](https://github.com/getsops/sops) + [age](https://github.com/FiloSottile/age) — in-memory secret injection (no plaintext `.env` on disk)
- A domain in **Cloudflare** + a **Cloudflare Tunnel** (public ingress; no open ports)
- A **Cloudflare R2** bucket (off-site DB backups)
- A **Zalo Official Account** + Zalo Developers app (patient messaging)
- A **vietmis.vn** clinic login (the upstream medical-records SaaS this crawls)
- An SMTP sender (Gmail App Password) for alert emails
- Credentials the clinic already owns; secrets are delivered to the host out-of-band

**To run locally** — no cloud needed. `cd backend && npm run dev` (tsx watch) against an
externally-provided Postgres/Redis/NocoDB/MinIO, or the LAN-only debug Docker stack
([`docs/operations/dev-stack.md`](docs/operations/dev-stack.md)). Node 22+, npm 10+.

---

## Configure — env + gathering vendor credentials

All configuration is environment variables, read in exactly one place
([`backend/src/shared/config.ts`](backend/src/shared/config.ts) — never `process.env`
elsewhere). There is **one** template, [`.env.example`](.env.example), split into
`COMMON` / `DEV OVERRIDES` / `PROD ONLY` / `OPTIONAL TUNABLES`.

```bash
# Production
cp .env.example .env.production      # fill COMMON + PROD ONLY sections

# Local dev
cp .env.example .env.dev             # fill COMMON, then uncomment the DEV OVERRIDES block
```

`config.ts` loads `.env.production` when `NODE_ENV=production`, else `.env.dev`. There is
**no plain `.env`**. Both files are gitignored — never commit real secrets.

### Where each vendor credential comes from

| Vendor | Vars | How to get it |
|---|---|---|
| **Cloudflare Tunnel** | `CF_TUNNEL_TOKEN`, `DOMAIN` | Zero Trust → Networks → Tunnels → Create → *Cloudflared* connector. Copy the token; route `nocodb.<DOMAIN>` and `s3.<DOMAIN>` to `http://traefik:80`. |
| **Cloudflare R2** | `CF_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | R2 → Create bucket → Manage API Tokens (Object Read & Write); Account ID is on the R2 overview. |
| **Zalo OA** | `ZALO_OA_ID`, `ZALO_APP_ID`, `ZALO_SECRET_KEY` | Zalo OA Manager (OA ID, Secret Key) + the Zalo Developers app that owns the OA (App ID). The access token is refreshed at runtime by the scheduler. |
| **vietmis.vn** | `VIETMIS_USER`, `VIETMIS_PASS` | The clinic's existing medical-records SaaS login. |
| **SMTP** | `NC_SMTP_*` | Gmail → enable App Passwords, generate one. |
| **NocoDB / MinIO / DB** | `ADMIN_USER`, `ADMIN_PASSWORD`, `NC_AUTH_JWT_SECRET`, `DB_*` | You choose these; `NC_AUTH_JWT_SECRET` = `openssl rand -hex 32`. MinIO root **must** equal `ADMIN_USER`/`ADMIN_PASSWORD`. |

### Secrets never touch disk in production

`.env.production` is only used to **author** secrets. Encrypt and delete the plaintext:

```bash
make secrets-encrypt     # .env.production → secrets.production.env (SOPS/age, committed)
rm .env.production        # never leave plaintext on the host
make secrets-edit        # later in-place edits, no plaintext file
```

Every prod command wraps compose in `sops exec-env secrets.production.env '<cmd>'`, which
decrypts in-memory and injects values into the process env. Details: [CLAUDE.md](CLAUDE.md)
§ *Server access & deploy model*.

---

## Boot it

### Production (GitHub-pull, automatic)

Deploy is **hands-off**: a systemd timer on the host polls `origin/master` every 2 min →
`git pull --ff-only` → `make prod-deploy` (rebuilds the backend containers). **You never
deploy by hand — you push to `master`.** First-host bring-up:

```bash
cp .env.example .env.production   # fill it in, then: make secrets-encrypt && rm .env.production
make prod-setup                   # npm install → build → up -d → db:init → NocoDB bootstrap
```

Full from-scratch + disaster-recovery procedure: [`docs/operations/deploy.md`](docs/operations/deploy.md).
Verify a deploy: [`docs/operations/verification.md`](docs/operations/verification.md).

### Local development

```bash
cd backend
npm install
npm run dev            # tsx watch on src/index.ts (combined dev entrypoint)
```

Or the isolated LAN debug Docker stack (own `clinic_dev` DB, notifications off + rerouted,
can never message a real patient): [`docs/operations/dev-stack.md`](docs/operations/dev-stack.md).

### Common commands

```bash
# Infra (Makefile — Docker/SOPS only)
make prod-deploy          # rebuild + restart backend containers
make prod-backup-now      # run the Postgres backup immediately
make prod-run CMD='…'     # any host command with secrets injected in-memory

# App (cd backend, npm)
npm run build             # tsc
npm run db:init           # apply schema.sql (additive-only)
npm run crawler -- --action=<scout|migrate-patients|refresh-patients|…>
npm test                  # vitest, unit project
npx tsc --noEmit          # type-check (run before commit)
```

The full, authoritative command list is in [docs/operations/commands.md](docs/operations/commands.md)
(the Makefile is infra-only; app commands live in `backend/package.json`).

---

## Tech stack

TypeScript (strict) · Node 22 · Express · Postgres 16 (`pg`) · Redis (`ioredis`) ·
Playwright (crawler) · MinIO (S3) · NocoDB (nurse UI) · Zalo OA/ZBS API · Vitest ·
Docker Compose · Traefik · Cloudflare Tunnel + R2 · SOPS/age.

## Status & honest caveats

Production is live. It is a **single-host, single-instance** deployment — the invariants
that keep it correct (one scheduler replica, one Zalo token writer, in-memory locks) are
documented and load-bearing. Known gaps, deliberate trade-offs, and the "is this a bug?"
FAQ live in [`docs/operations/troubleshooting.md`](docs/operations/troubleshooting.md) and
the tracked [`docs/dev/must-fix.md`](docs/dev/must-fix.md) register. This repo scrubs real
patient/operator data per [`docs/dev/data-anonymization.md`](docs/dev/data-anonymization.md).

**Clinic:** 907/9 Trần Hưng Đạo, Phường Chợ Quán, TP.HCM · 0968945045 · https://zalo.me/1341741548753187671
