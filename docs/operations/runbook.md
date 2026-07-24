---
name: runbook
description: Alert-to-action map for every healthcheck dimension, plus a dependency-down catalog — what the operator observes, what still works, and the first diagnostic for each failure.
---

# Operations Runbook

> Status: CURRENT — verified 2026-07-21 against `backend/src/services/healthcheck/report.ts`,
> `probes.ts`, `index-scheduler.ts`, and the workflow handlers. Closes must-fix M9.
> Companion: [verification.md](verification.md) (the "is prod OK?" checklist) and
> [troubleshooting.md](troubleshooting.md) (known gotchas / deliberate trade-offs).

**How alerts reach you today:** the health board is computed on demand at
`GET /health/report` and every ~15 min by the alert cron inside `backend-api`
(`HEALTHCHECK_CRON=*/15 * * * *`) — which emails you **only** when a check is `down`,
**only** if `HEALTHCHECK_ENABLED=true` (defaults **false** in compose — must-fix G1),
deduped via `alert_state` so the same `down` re-emails at most once per
`HEALTHCHECK_ALERT_REPEAT_HOURS` (default 6 h). The separate 07:00-VN daily cron is now
the business digest (`MONITOR_DIGEST_CRON`), not the health report. The Healthchecks.io
dead-man's-switch pings on every completed run. Between runs, run
`make prod-healthcheck-now` or hit `/health/report` yourself.

---

## A. Alert → action

Check names below are exactly the `name` fields emitted by `report.ts` (they appear in
the alert email body and the `/health/report` JSON).

| Check | It means | First command | Escalation |
|---|---|---|---|
| `service:db` / `service:redis` / `service:minio` / `service:nocodb` / `service:api` / `service:scheduler` | That container failed its probe over `prodnet` (HTTP 2xx / `SELECT 1` / `PING`, 5 s timeout) | `docker ps -a` then `docker logs <container> --tail 100` | `docker restart <container>`; if it crash-loops, check host RAM/disk (`free -h`, `df -h`) — the host has OOM-wedged before. Restore path: [deploy.md](deploy.md) → boot procedures |
| `crawler` | No **successful** `cron-incremental-prescription-refresh` run in 45 min — wedged (no run-log rows) or failing every tick (rows with `ok=f`). Detail string says which | `docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c "SELECT ok, started_at, error_msg FROM scheduler_run_log WHERE job_name='cron-incremental-prescription-refresh' ORDER BY started_at DESC LIMIT 6;"` | Rows failing → read `error_msg` + `docker logs clinic_backend_scheduler`; likely vietmis-side, see table B. No rows at all → wedge; autoheal should have restarted it — if not, `docker restart clinic_backend_scheduler` and check autoheal logs |
| `zalo-token` | Token file missing, the 4-h refresh cron's latest run failed, no successful refresh in 9 h, or token < 3 h from expiry. Sends break when it expires | `docker exec clinic_backend_scheduler node -e "fetch('http://localhost:3001/health/zalo-token').then(r=>r.text()).then(console.log)"` then the run-log query above with `job_name='cron-zalo-token-refresh'` | Refresh errors in `error_msg` → if the refresh_token is burned/expired, **manual re-auth**: fresh token pair from Zalo API Explorer → `.secrets/zalo-tokens.json` on the host → restart scheduler (`npm run zalo:auth` validates). ⚠ Only one person can re-auth the OA (must-fix M8/M10). Do NOT set `ZALO_CAN_REFRESH_TOKENS` anywhere but the scheduler |
| `zalo-delivery` | ≥ 50 % of the last 24 h messaging events failed (only judged when ≥ 3 total) — systemic: billing/quota, token, or template problem | `docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c "SELECT status, payload->>'error' AS err, count(*) FROM patient_workflow_events WHERE created_at > now()-interval '24 hours' GROUP BY 1,2;"` | Error text names the cause: ZBS quota/billing → top up in Zalo Business dashboard; `-1124`/template → template params or registration; auth codes → see `zalo-token`. **Failed events are terminal — no retry exists (audit DEL-2);** after fixing the cause, affected patients were NOT notified |
| `notify-activity` | Zero **successful** patient sends in `HEALTHCHECK_NOTIFY_SILENCE_DAYS` (default 2). The whole pipeline (crawler → workflow → Zalo) may be starved — or it's genuinely a quiet stretch | Same event query as above, plus: is `notifications_enabled` actually on? `docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c "SELECT * FROM settings WHERE key_name='notifications_enabled';"` | If events are all `skipped` → the gate is off **or Postgres reads are failing inside the handlers** (see OBS-1 note below). If no events are being created at all → crawler side, see `crawler` row. If it's a real quiet weekend, raise `HEALTHCHECK_NOTIFY_SILENCE_DAYS` |
| `daily-reset` | Scheduler uptime > 26 h — the nightly 00:00-VN liveness→autoheal hygiene restart is not firing | `docker ps` (autoheal running?), `docker logs clinic_autoheal --tail 50`, and scheduler `/health/liveness` during the 00:xx-VN window | Autoheal dead → `docker compose … up -d autoheal`. Liveness never returning 503 in the window → check the scheduler container healthcheck in compose. Manual stopgap: `docker restart clinic_backend_scheduler` |
| *(no email at all, ever)* | Healthchecks.io fires "ping missing" — the api container, the VM, or its network egress is dead: the one failure the in-process monitor cannot self-report | SSH to the host; if SSH fails, check the home network / power (clinic-0 is a home server) | Host dead → [deploy.md](deploy.md) → "Boot a new host — FAST" using the latest R2 backup ([backup-restore.md](backup-restore.md)) |

> **OBS-1 trap (audit `OBS-1`):** `isNotificationsEnabled()` returns **false on any DB
> error** — a Postgres outage during handler runs is indistinguishable from "operator
> muted notifications": every event quietly goes `skipped` and nothing looks broken
> except `notify-activity` two days later. If you see unexpected `skipped` events,
> check `service:db` before assuming someone flipped the switch.

---

## B. Dependency down → what you'll observe

| Dependency | What the operator observes | What still works | First diagnostic |
|---|---|---|---|
| **Postgres down** | Miniapp: `/api/v1/clinic` may keep serving from Redis for ≤ 5 min, then 500s; `POST /appointments` 500s immediately. Scheduler: every job writes failure logs; run-log rows are lost too (the audit write itself needs the DB). Workflows: handlers' `notifications_enabled` read fails → **events marked `skipped`, exactly as if notifications were muted** (audit OBS-1 — no distinct signal). Health board: `service:db` down — but note the board's own SQL collectors degrade to healthy-looking defaults on query failure (audit OBS-2 / must-fix M14), so trust `service:db`, not the green crawler/zalo rows next to it | Traefik/tunnel routing; NocoDB login page (errors on data); static miniapp | `docker logs clinic_db_prod --tail 50`; `docker exec clinic_db_prod pg_isready`; `df -h` (disk-full kills Postgres first — nothing monitors disk, must-fix M3) |
| **Redis down** | Almost nothing user-visible: `backend-api` logs `Redis error — operating without cache` (warn) and falls back to per-request Postgres reads (`docs/services/backend-api.md`). Slightly higher DB load. Health board: `service:redis` down | Everything — the cache is optional by design | `docker exec clinic_redis redis-cli ping`; `docker logs clinic_redis --tail 50` |
| **vietmis — site down / unreachable** | Incremental refresh fails every 5 min: run-log rows `ok=f` with nav/timeout errors; `crawler` check goes `down` after 45 min. Liveness does NOT restart-loop (completed-but-failed runs still write rows — that's deliberate, `liveness.ts`). No new prescriptions/patients ingested; workflow sends for already-known events continue | All patient-facing serving (API, NocoDB, existing data); reminder/post-checkup sends for events already created | `curl -sI https://clinic.vietmis.vn | head -1` from the host; `error_msg` in run-log rows |
| **vietmis — DOM drift** (site changed, selectors return empty lists) | **No signal today.** A zero-row scrape is a GREEN run — `ok=t`, fresh run-log row, `crawler` check happy (audit DATA-2; must-fix G4 — volume-floor probe planned, not built). Scraped fields can also silently diverge (crawler DOM is `as`-asserted, no validation). The only current tells: `notify-activity` goes down after 2 silent days, and `SELECT max(last_synced_at) FROM vietmis_prescriptions` stops advancing while the clinic is demonstrably seeing patients | Everything appears to work — that is the problem | `docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c "SELECT max(last_synced_at) FROM vietmis_prescriptions;"` vs. what the nurses say; then manually eyeball the vietmis list page |
| **vietmis — login failure** (password changed, session scheme changed) | **No named probe (must-fix G5).** Surfaces as generic crawl failures (`ok=f` rows whose `error_msg`/logs mention login/redirect) — or, worse, as empty-result GREEN runs, i.e. the DOM-drift signature above | Same as site-down | `docker logs clinic_backend_scheduler 2>&1 | grep -i -E "login|auth" | tail`; verify the `VIETMIS_USER`/`VIETMIS_PASS` in the encrypted secrets still work by logging in manually (`make prod-run CMD='printenv VIETMIS_USER VIETMIS_PASS'`) |
| **Zalo API errors / outage** | Sends fail → events `failed` (**terminal, no retry — audit DEL-2**); `zalo-delivery` alerts only at ≥ 50 % of ≥ 3 sends, so a trickle of failures is silent (G2). Token refresh failures surface via `zalo-token` — up to 24 h later in email terms (G3). Error codes: `ZaloApiError` categories in `shared/zalo/errors.ts`. **Graph-API `-501` geo-block has its own table — see [troubleshooting.md](troubleshooting.md) § "Zalo Graph API returns `error=-501`"; don't re-derive it here** | Everything except outbound Zalo messages and (if Graph blocked) profile verification — `/appointments` is soft-auth and keeps landing bookings either way | Event `payload->>'error'` query (table A `zalo-delivery` row); `docker logs clinic_backend_scheduler 2>&1 | grep -i zalo | tail -20` |
| **Cloudflare tunnel down** | Public URLs dead (`nocodb.<domain>` and `s3.<domain>` → 502/530 at Cloudflare edge): miniapp can't reach the API, nurses can't reach NocoDB. **Internal health board stays all-green** — nothing probes the public edge (honest gap: no external-URL probe exists; the dead-man's ping still leaves via normal egress, so even Healthchecks.io stays quiet) | The entire backend: crawls, workflows, Zalo sends (all egress-only), DB, backups | `docker logs clinic_cloudflared --tail 50`; Cloudflare Zero Trust → Tunnels → connector status; `curl -sI https://nocodb.<domain>` from your PC |
| **SMTP (Gmail) broken** | Alert emails silently stop — `sendAlertEmail` failures are logged (`failed to send alert email`) but never retried, and an unconfigured SMTP is just a warn. NocoDB invite emails also fail. The dead-man's ping is separate and keeps going, so Healthchecks.io will NOT notice | Everything except email delivery | `docker exec clinic_backend_api node dist/scripts/run-health-report.js --force-email` then check the inbox + `docker logs clinic_backend_api 2>&1 | grep -i smtp` |

---

## After any incident

1. Re-run the full [verification.md](verification.md) checklist.
2. If patient messages were missed (`failed`/`skipped` events during the window): there is
   **no automatic replay** — list the affected events (table A `zalo-delivery` query,
   widen the interval) and decide manually; `runWorkflowForPrescription` in
   `services/workflows/run-workflow.ts` can re-fire a single prescription's pending
   events, but `failed` events stay failed (DEL-2).
3. If the incident revealed a new failure signature, add it to
   [troubleshooting.md](troubleshooting.md) (gotchas) or this file (procedures).

---

## C. Recovery after extended downtime (box died for N days)

When clinic-0 was off for a stretch (power/network outage, host down), the pipeline
self-heals on restart in a **fixed order** — you do not replay anything by hand. This
section is what fires, in what sequence, how to confirm each stage, and the two outcomes
that look alarming but are normal (a draining backlog, a few duplicate messages).

All confirm queries below run through the same wrapper as table A:
`docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c '<sql>'`.

### C.1 — What runs, in what order, on restart

1. **Startup stale-job recovery.** `checkAndRecoverOnStartup()` (`services/scheduler/scheduler.ts`)
   runs once at the tail of `startCronScheduler()`. It reads `scheduler_run_log`, finds jobs
   past their `STALE_THRESHOLDS` (`cron-incremental-prescription-refresh` 30 min,
   `cron-daily-maintenance` 25 h, `cron-zalo-token-refresh` 5 h) and **re-fires them
   immediately** so the box catches up instead of waiting for the next natural tick.
   Confirm the three recovered jobs show a fresh `started_at` a minute or two after boot:
   `SELECT job_name, MAX(started_at) FROM scheduler_run_log GROUP BY 1`.
2. **Incremental crawl catch-up.** `cron-incremental-prescription-refresh` (every 5 min; also
   the job step 1 re-fires). The activity gate + deep page budget (`maxPages: 100`, ≈2000 rows)
   pulls every prescription created during the outage; each new one runs the F3
   `handle-prescription-delivery` handler, which marks the event `done` and **enqueues an
   `outbox_messages` row** (`enqueueOutbox`). The producer-side `notifications_enabled` gate
   still applies — a muted clinic enqueues nothing. Confirm the crawl reached "now":
   `SELECT max(first_synced_at) FROM vietmis_prescriptions`.
3. **Reconciler.** `cron-reconciler` (every 30 min) derives any `prescription_delivery` event
   the crawl landed a prescription for but never created (a crash between the prescription
   upsert and the event create), and re-drives recently-`failed` events. Its candidate scan is
   **bounded by `reconcile_watermark`** (seeded to the deploy timestamp on first read): it only
   looks at prescriptions created at/after the watermark, so **it will NOT re-notify
   prescriptions that predate the last watermark advance — a long outage does not spam
   historical patients.** (The real idempotency backstop is `outbox_messages.dedup_key UNIQUE`;
   the watermark only bounds how far back the scan reaches.) Confirm the watermark is advancing
   and see the derived work land as pending outbox intents:
   `SELECT value FROM workflow_state WHERE key='reconcile_watermark'` and
   `SELECT count(*) FROM patient_workflow_events WHERE status='pending'`.
4. **Outbox reaper.** `cron-outbox-reaper` (every 60 s) resets any row a mid-send crash left
   `claimed` past the 10-min lease (`OUTBOX_CLAIM_TTL_MINUTES`) back to `pending` (attempts+1)
   so the worker retries it. Confirm the stranded-claims count trends to 0:
   `SELECT count(*) FROM outbox_messages WHERE status='claimed' AND claimed_at < now() - interval '10 minutes'`.
5. **Outbox worker.** `cron-outbox-worker` (every 15 s) claims `pending` in batches
   (`FOR UPDATE SKIP LOCKED`), sends via Zalo with backoff, marks `sent`; the unsendable is
   dead-lettered (`dead`) and a dead-letter email fires. Confirm the queue drains — `pending`
   falls, `sent` rises: `SELECT status, count(*) FROM outbox_messages GROUP BY 1`.

### C.2 — What to check (is the backlog draining?)

- **`pending` falling over successive minutes** — re-run the step-5 query a few times. A
  shrinking `pending` bucket behind a ticking worker is healthy drain, not a fault.
- **`dead` count + error categories** — `SELECT last_error->>'category', count(*) FROM outbox_messages WHERE status='dead' GROUP BY 1`.
- **The `outbox-deadletter` health dimension** on `GET /health/report` (or `make prod-healthcheck-now`)
  — this is the authoritative terminal-failure signal, distinct from `zalo-delivery` (a fail-rate).

> **NOTE-8 — dead rows are TERMINAL, not auto-redriven.** Nothing in the system re-drives a
> `dead` outbox row. In particular the reconciler will NOT rescue it: its event-existence check
> sees the `prescription_delivery` event already exists, derives nothing, and never re-enqueues.
> You **must act on the dead-letter email** — fix the root cause (burned token / ZBS quota or
> billing / template registration), then re-enqueue or resolve at source. A `dead` bucket that
> grows during recovery is real lost patient notifications, not drain that will clear itself.

### C.3 — The ordering dependency

The stages are strictly ordered: the crawl must **land** the prescriptions before the reconciler
can **derive** their events, which must exist before the worker can **deliver** them — so a
`pending` outbox backlog sitting behind a healthy, ticking worker is normal drain, not a fault.

### C.4 — The at-least-once caveat (a few duplicates are expected)

> A crash in the worker's send→commit window can re-send a message the patient already received:
> delivery is documented **at-least-once, not exactly-once** (the ZBS `tracking_id` dedup hint is
> unverified, and the local `zalo_messages` sent-ledger only closes the gap it can observe). After
> a big recovery a **small number of duplicate notifications is expected, not a bug.** See the
> `zalo-delivery` row in [table A](#a-alert--action) and
> [`delivery-and-outbox.md` § "Delivery semantics"](../design/delivery-and-outbox.md#delivery-semantics).

### C.5 — Follow-up note (metrics read enqueue, not send)

> **Tracked follow-up.** `v_daily_messages` and the `notify-activity` + `zalo-delivery` health
> dimensions still count `patient_workflow_events.status` — which **post-cutover means enqueued**
> (`done` = the event was handed to the outbox), **not** actually sent by Zalo. The authoritative
> "sent" signal is `zalo_messages` + `outbox_messages.status='sent'`. Until those metrics are
> re-pointed at the real send-truth (a tracked follow-up), read them as enqueue-volume proxies and
> trust the `outbox-deadletter` dimension for genuine delivery failure.

### C.6 — ⚠ Single-writer invariant: replicas MUST stay 1

> **NOTE-9 — never scale `backend-scheduler` past one replica.** A second replica double-sends
> and double-alerts. The Zalo refresh_token is **single-use** (a second refresher burns it), the
> reconciler has a candidate race, and dead-letter email dedup all assume a **single writer**. The
> in-process job mutex (`tryAcquire`) is per-process — **it does NOT cross containers** — so a
> second scheduler would run every cron in parallel: duplicate patient sends, duplicate dead-letter
> emails, and a burned token. Any future scaling / HA change must preserve single-writer for
> `backend-scheduler` (and must not set `ZALO_CAN_REFRESH_TOKENS` anywhere else — see table A
> `zalo-token`).
