---
name: data-retention
description: Current facts about where patient data lives and how long it is kept — no invented policy; ends with the decision list the operator must actually make.
---

# Data Retention & PII Surfaces

> Status: CURRENT — verified 2026-07-21 against `db/schema.sql`, `docker-compose.prod.yml`,
> `shared/logger.ts`, `infra/backup/backup.sh`, and `docs/operations/troubleshooting.md`.
> This doc records **current facts only** — it does not invent policy. The policy
> decisions the operator still owes are listed at the end (must-fix M4).

---

## Where patient data lives

| Store | What (PII content) | Retention today |
|---|---|---|
| Postgres `clinic` — `vietmis_patients` | name, birth year/age, gender, **phone**, **address**, job, free-text medical notes, full scraped profile in `raw_data` JSONB | **Indefinite** |
| `vietmis_prescriptions` (+`_medicines`) | diagnosis, reason for visit, doctor, medicines, dates; merged raw JSON | Indefinite |
| `vietmis_patient_files` | titles/metadata of attached medical documents (X-rays, reports) | Indefinite |
| `clients` | name, normalized phone, last diagnosis, exam dates, agent notes | Indefinite |
| `zalo_contacts` | Zalo id, phone, display name, avatar URL, raw profile JSON | Indefinite |
| `zalo_messages` | **full message content** of every outbound (and any inbound) Zalo message, incl. names/dates/prescription details | Indefinite |
| `miniapp_appointments` | name, phone, address, **symptoms free-text**, schedule | Indefinite |
| `patient_workflow_events` | prescription codes, error strings (may embed phone/name from failures) | Indefinite (append-only by design) |
| Postgres `noco` | NocoDB metadata: views, comments nurses may write on patient rows | Indefinite |
| MinIO `./minio-data/` (host bind-mount) | patient **profile photos** + attached **medical files** (PDF/images) | Indefinite; **bucket is public-read** behind the `pks3.<domain>` route — key-guessing is the only barrier (must-fix M7) |
| `backend/logs/app.log` (in-container) | log lines routinely include patient codes, phones, names in warn/error context | Unbounded growth, **no rotation** (must-fix G6) — but ephemeral: the file lives inside the container layer and is lost on every rebuild/redeploy. No shipping, no archive |
| Backups — local `<repo>/backups/` | full `clinic` + `noco` dumps (= everything above) | **7 daily + monthly kept 90 d** — the only rotation that exists anywhere |
| Backups — R2 `clinic-backups/db/` | same dumps off-site | daily 30 d, weekly 84 d (bucket lifecycle) — objects exist only since 2026-07-21 |
| **Google Sheet (booking dual-write)** | name, phone, symptoms, schedule of every miniapp booking — the miniapp POSTs to the Sheet **and** the backend in parallel ([troubleshooting.md](troubleshooting.md) § "Booking complete UI but no row") | Indefinite, **outside every backup/retention/access control in this repo**. This is a PII surface in its own right, so far discussed only as a UX bug — must-fix **M4** |
| `.secrets/` (Zalo tokens), SOPS secrets | credentials, not patient data — listed for completeness | Indefinite; rotation policy also undefined (M7) |

Cross-cutting facts:

- **Right-to-delete is unimplemented.** No endpoint, script, or procedure deletes a
  patient across stores. Worse, deletion wouldn't stick for vietmis-sourced rows: the
  crawler's gap/integrity checks re-create any `vietmis_patients` row that still exists
  on vietmis (deleting there is outside this system's control). A real deletion
  procedure must cover: Postgres rows (FK cascades exist from `vietmis_patients` and
  `patient_workflows`), MinIO objects, `zalo_messages`, backups within their rotation
  window, the Google Sheet, and a suppression mechanism against crawler resurrection.
- **Retention is "indefinite by default" everywhere except backup rotation.** Nothing
  prunes `zalo_messages`, `scheduler_run_log`, `patient_workflow_events`, or NocoDB
  audit data.
- Data subjects are patients of a Vietnamese clinic; no consent records or legal-basis
  documentation exist in this repo.

## Retention floor ≥ reconciler re-examination window (F4)

The delivery reconciler (`services/delivery/reconciler.ts`, `cron-reconciler`, every 30 min)
re-derives missing `prescription_delivery` events and re-drives recently-`failed` events. Its
idempotency backstop is **`outbox_messages.dedup_key UNIQUE`**, not event-existence and not the
watermark: a rebuilt delivery intent enqueues the same stable
`workflow_event:{prescription_code}:prescription_delivery` key, so `ON CONFLICT (dedup_key) DO
NOTHING` makes the re-derive a no-op **as long as the already-sent outbox row still exists**.

This makes retention a **correctness** constraint, not just a storage one:

> **Hard rule:** `outbox_messages` **and** `patient_workflow_events` retention MUST exceed the
> reconciler's re-examination window. If a prune deletes an outbox row (or its delivery event)
> that is still inside the window, the reconciler re-derives the intent and **resurrects an
> already-sent delivery — a duplicate patient message.**

Re-examination window = `config.reconciler.safetyLapMs` + reconciler cadence (30 min) +
`config.reconciler.failedLookbackDays`. With the shipped defaults:

| Term | Config | Default |
|---|---|---|
| Watermark safety lap | `RECONCILER_SAFETY_LAP_MS` | 30 min |
| Reconciler cadence | `SCHEDULE_RECONCILER` (`scheduler.ts`) | 30 min |
| Failed re-drive lookback | `RECONCILER_FAILED_LOOKBACK_DAYS` | 7 days |

→ **retention floor ≈ 7 days + 60 min** (7 days 1 hour). Any prune of `outbox_messages` or
`patient_workflow_events` MUST keep rows for **strictly longer** than this floor. If either
`RECONCILER_SAFETY_LAP_MS` or `RECONCILER_FAILED_LOOKBACK_DAYS` is raised, the floor rises with
it — recompute before shortening any retention window.

**Today this is satisfied trivially:** nothing prunes `outbox_messages` or
`patient_workflow_events` (both retained indefinitely, per the table above). The constraint is
recorded here so a future prune job (the roadmap for `patient_workflow_events` / outbox cleanup)
cannot be written below the floor without this doc flagging it.

## Decisions needed (operator)

Recorded here so they stop being implicit. Each needs an explicit call, even if the
call is "accept as-is":

1. **Google Sheet dual-write (M4):** kill it (miniapp change + flip `submitAppointment`
   to fail on backend failure), or declare it a system of record with named access
   control + retention.
2. **Patient-data retention period:** keep clinical rows forever, or define a horizon
   (e.g. N years after last visit) — affects Postgres, MinIO, and backups.
3. **`zalo_messages` content retention:** message bodies duplicate clinical info;
   decide whether content (vs. metadata) needs pruning.
4. **Right-to-delete procedure:** define the multi-store checklist above, including the
   crawler-resurrection suppression question.
5. **Log policy (G6):** rotation/JSON is roadmap Phase D; separately decide whether
   phones/names belong in log lines at all.
6. **MinIO public-read exposure (M7):** move behind auth/Cloudflare Access or accept
   key-guessing risk explicitly. Same review for NocoDB (full patient DB behind one
   password on the public internet).
7. **Backup retention adequacy:** 30/84-day R2 horizons cap how far back any recovery
   — or any deletion obligation — can reach; confirm both directions are acceptable.
