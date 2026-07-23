---
name: verification
description: Ordered "is prod operational?" checklist for any deploy or any doubt — exact commands with expected-healthy sample outputs, ending with where to go when a check fails.
---

# Prod Verification Checklist

> Status: CURRENT — verified 2026-07-21 against `index-api.ts`, `index-scheduler.ts`,
> `docker-compose.prod.yml`, and the Makefile. Generalized from the one-time migration
> checklist in `docs/dev/migration-do.md` (closes must-fix G10).

Run this after **every** deploy (auto-deploy picked up a merge, manual `make prod-deploy`,
host reboot, restore) — and any time you wonder "is prod actually OK right now?".
Checks are ordered so the earliest failure points at the layer that broke.

All commands run **on the prod host** (SSH in first) unless marked `[anywhere]`.
Sample outputs are representative healthy examples — your timestamps/counts will differ.

> Ports 3001/3002 are not published to the host — probe backend containers with
> `docker exec … node -e "fetch(…)"` (the containers have node, not curl).

---

## 1. The deploy actually landed

```bash
tail -20 ~/clinic-backend/logs/auto-deploy.log
git -C ~/clinic-backend rev-parse --short HEAD   # must equal the commit you pushed
systemctl status clinic-deploy.timer --no-pager | head -5
```

Expected: the log tail shows a recent pull + `make prod-deploy` with no build errors;
`HEAD` matches your pushed SHA; the timer is `active (waiting)`.

If HEAD is right but containers are old → the build failed mid-deploy; read the full
auto-deploy.log. See [deploy.md → Rollback](deploy.md#rollback).

## 2. Containers up

```bash
cd ~/clinic-backend
# Compose interpolates the file (some vars are `${VAR:?required}`), so inject secrets:
make prod-run CMD='docker compose -f docker-compose.prod.yml ps'
# (or, no secrets needed: docker ps --filter label=com.docker.compose.project=clinic-backend)
```

Expected — **10 containers**, all `Up`; `clinic_backend_scheduler` additionally `(healthy)`:

```
NAME                       STATUS
clinic_autoheal            Up 2 days
clinic_backend_api         Up 5 minutes
clinic_backend_scheduler   Up 5 minutes (healthy)
clinic_backup              Up 2 days
clinic_cloudflared         Up 2 days
clinic_db_prod             Up 2 days (healthy)
clinic_minio_prod          Up 2 days (healthy)
clinic_nocodb_prod         Up 2 days
clinic_redis               Up 2 days (healthy)
clinic_traefik             Up 2 days
```

Notes:
- `clinic_backend_zalo` is **absent by design** (`profiles: [disabled]`).
- Scheduler may show `(health: starting)` for up to 5 min after a restart
  (`start_period: 300s`) — that is fine.
- `Restarting` or `(unhealthy)` beyond 5 min → [runbook.md](runbook.md).

## 3. API liveness — `/health`

```bash
docker exec clinic_backend_api node -e \
  "fetch('http://localhost:'+(process.env.PORT||3002)+'/health').then(r=>r.text()).then(console.log)"
```

Expected:

```json
{"ok":true,"mode":"api"}
```

## 4. Scheduler liveness + uptime — `/health`

```bash
docker exec clinic_backend_scheduler node -e \
  "fetch('http://localhost:'+(process.env.PORT||3001)+'/health').then(r=>r.text()).then(console.log)"
```

Expected:

```json
{"status":"ok","mode":"scheduler","uptimeSeconds":31882}
```

`uptimeSeconds` should be **< 93600 (26 h)** — the nightly 00:00-VN hygiene restart
(liveness → autoheal) resets it every night. Larger = the reset chain is stuck.

## 5. Zalo token — `/health/zalo-token`

```bash
docker exec clinic_backend_scheduler node -e \
  "fetch('http://localhost:'+(process.env.PORT||3001)+'/health/zalo-token').then(r=>Promise.all([r.status,r.text()])).then(console.log)"
```

Expected — HTTP 200 and ~21–25 h of runway (the 25 h token is re-refreshed every 4 h,
so a healthy value is always in that band):

```
[ 200, '{"ok":true,"expiresAt":"2026-07-22T08:14:02.000Z","remainingSeconds":82441}' ]
```

`503` + `"No token file"`, or `remainingSeconds` under ~7200 → token refresh is broken →
[runbook.md](runbook.md) `zalo-token` row. After a scheduler restart also confirm the boot
refresh in logs:

```bash
docker logs clinic_backend_scheduler 2>&1 | grep -i "zalo token" | tail -3
# [scheduler] Zalo tokens refreshed on startup
```

## 6. Scheduler wedge check — `/health/liveness`

```bash
docker exec clinic_backend_scheduler node -e \
  "fetch('http://localhost:'+(process.env.PORT||3001)+'/health/liveness').then(r=>r.text()).then(console.log)"
```

Expected:

```json
{"healthy":true,"reason":"ok"}
```

`{"healthy":false,"reason":"incremental-refresh stale — crawler likely wedged"}` means
no incremental-refresh run has completed in 45 min — autoheal will restart the container
on its own; if it recurs, [runbook.md](runbook.md) `crawler` row.
(`"daily hygiene restart window"` at 00:00–01:00 VN is normal.)

## 7. Full health board — `/health/report`

```bash
docker exec clinic_backend_api node -e \
  "fetch('http://localhost:'+(process.env.PORT||3002)+'/health/report').then(r=>r.text()).then(console.log)"
# or, same snapshot + email-if-down + dead-man's ping:
make prod-healthcheck-now
```

Expected — HTTP 200, `healthy: true`, empty `alerts`, every check `ok`:

```json
{"healthy":true,"alerts":[],"checks":[
  {"name":"service:db","severity":"ok","detail":"db is up"},
  {"name":"service:redis","severity":"ok","detail":"redis is up"},
  {"name":"service:minio","severity":"ok","detail":"minio is up"},
  {"name":"service:nocodb","severity":"ok","detail":"nocodb is up"},
  {"name":"service:api","severity":"ok","detail":"api is up"},
  {"name":"service:scheduler","severity":"ok","detail":"scheduler is up"},
  {"name":"crawler","severity":"ok","detail":"crawler refreshed 3 min ago"},
  {"name":"zalo-token","severity":"ok","detail":"Zalo token valid for 23h"},
  {"name":"zalo-delivery","severity":"ok","detail":"only 2 sends in 24h — too few to judge"},
  {"name":"notify-activity","severity":"ok","detail":"last patient notification 5h ago"},
  {"name":"daily-reset","severity":"ok","detail":"scheduler up 9h"}
]}
```

Acceptable non-`ok` values on a fresh deploy/restore: `notify-activity` = `warn`
("no successful patient notification on record yet") and `crawler` = ok with
"no successful refresh history yet". Any `down` → [runbook.md](runbook.md).

## 8. Redis cache

```bash
docker exec clinic_redis redis-cli GET clinic:config:v2
```

Expected — either the cached clinic-config JSON:

```
"{\"clinic_name\":\"Phòng Khám Cơ Xương Khớp\",\"clinic_address\":\"907/9 Trần Hưng Đạo, Q5, TP.HCM\",...}"
```

…or `(nil)`. **`(nil)` is not a failure** — the key has a 5-min TTL and only exists after
a recent `/api/v1/clinic` request. To prove the cache path works: run the check in step 10
first, then re-run this GET and expect the JSON.

(The key is `clinic:config:v2`. `make prod-cache-bust` still deletes `v1` — a no-op,
known broken; see `docs/dev/must-fix.md` M15.)

## 9. Postgres sanity counts

```bash
cd ~/clinic-backend
# $DB_USER comes from the encrypted secrets, injected in-memory (no .env.production file):
sops exec-env secrets.production.env bash -c '
docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c \
  "SELECT (SELECT count(*) FROM vietmis_patients)        AS patients,
          (SELECT count(*) FROM vietmis_prescriptions)   AS prescriptions,
          (SELECT count(*) FROM miniapp_appointments)    AS appointments;"
docker exec clinic_db_prod psql -U "$DB_USER" -d clinic -c \
  "SELECT job_name, ok, started_at FROM scheduler_run_log ORDER BY started_at DESC LIMIT 5;"
'
```

Expected: non-zero counts consistent with yesterday (after a restore: matching the
source host's last numbers), and the run-log tail shows a
`cron-incremental-prescription-refresh` row with `ok = t` started **within the last
~10 min**:

```
 patients | prescriptions | appointments
----------+---------------+--------------
     1482 |          3917 |           42

               job_name                | ok |       started_at
---------------------------------------+----+------------------------
 cron-incremental-prescription-refresh | t  | 2026-07-21 09:35:00+00
 cron-reminder-check                   | t  | 2026-07-21 09:35:00+00
 ...
```

> The old migration checklist counted a `patients` table — that table does not exist;
> the real tables are `vietmis_patients` / `clients`.

## 10. Public route (through Cloudflare + Traefik) `[anywhere]`

```bash
curl -s https://nocodb.<domain>/miniapp/health
curl -s https://nocodb.<domain>/miniapp/api/v1/clinic | head -c 300
```

Expected:

```json
{"ok":true,"mode":"api"}
{"ok":true,"data":{"clinic_name":"Phòng Khám Cơ Xương Khớp","clinic_address":"907/9 Trần Hưng Đạo, Q5, TP.HCM","clinic_phone":"0968945045","working_hours":"{\"mon\":{...
```

Also confirm NocoDB renders: open `https://nocodb.<domain>` and log in. A timeout/522 here
with steps 1–9 green = tunnel problem → [runbook.md](runbook.md) Cloudflare-tunnel row.

## 11. (Restores and schema changes only) backup ran

```bash
ls ~/clinic-backend/backups/postgres/daily/ | tail -3
docker exec clinic_backup rclone lsl r2:clinic-backups/db/daily/ | tail -3
```

Expected: a directory for last night (or today if you ran `make prod-backup-now`), and
matching objects in R2. Details: [backup-restore.md](backup-restore.md).

---

## When something fails

Go to **[runbook.md](runbook.md)** — table A maps each health-check name to its meaning,
first command, and escalation; table B maps each dependency (Postgres, Redis, vietmis,
Zalo, tunnel, SMTP) to what you'll observe when it's down.
