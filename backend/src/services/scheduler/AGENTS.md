# services/scheduler — Cron Trigger Orchestration

Scheduled background jobs. `startCronScheduler()` is called once at server boot from [src/index-scheduler.ts](../../../index-scheduler.ts).

**Role:** Timer orchestration only. No business logic — delegates to `services/workflows/` for all patient pipeline work.

**Up:** [AGENTS.md](../../../../AGENTS.md)
**Siblings:** [vietmis-crawler/AGENTS.md](../vietmis-crawler/AGENTS.md) · [db-sync/AGENTS.md](../db-sync/AGENTS.md) · [workflows/AGENTS.md](../workflows/AGENTS.md) · [zalo/AGENTS.md](../zalo/AGENTS.md)
**Shared:** [shared/runner.ts](../../../shared/runner.ts) · [shared/logger.ts](../../../shared/logger.ts)

---

## File map

| File | Purpose |
|---|---|
| [scheduler.ts](scheduler.ts) | Job registration entrypoint — scaffold, no jobs registered yet |

---

## [scheduler.ts](scheduler.ts)

`startCronScheduler()` is the only export. Add `node-cron` schedules here.
Job bodies should call functions from other services — [crawler/index.ts](../crawler/index.ts), zalo sender, DB queries.
The scheduler only orchestrates timing — no business logic lives here.

**Pattern for adding a job:**

```typescript
import cron from "node-cron";
import { runService } from "../../shared/runner";
import { crawlerRefreshPatients } from "../crawler";

export function startCronScheduler(): void {
  // Daily patient refresh at 02:00 Vietnam time (UTC+7 → 19:00 UTC)
  cron.schedule("0 19 * * *", () => {
    runService("cron:refresh-patients", () => crawlerRefreshPatients());
  });
}
```

Always wrap job bodies in `runService()` from [shared/runner.ts](../../../shared/runner.ts) —
handles logging and prevents unhandled rejections from crashing the server process.

---

## Status

**Active.** 5 jobs registered. Toggle any without restart via `clinic_config` table.

| Job key | Cadence | Status | Delegates to |
|---|---|---|---|
| `cron-sync-patients` | Daily 02:00 VN | Active | `crawler/` |
| `cron-poll-new-patients` | Every 5 min | Active | `crawler/` |
| `cron-reminder-check` | Daily 15:00 VN | Stub | `workflows/` |
| `cron-post-exam-check` | Daily 16:00 VN | Stub | `workflows/` |
| `cron-admin-digest` | Daily 14:00 VN | Stub | `workflows/` |

Toggle without restart:
```sql
UPDATE clinic_config SET value='false' WHERE key='cron_sync_patients_enabled';
```

---

## Testing

| What | Level | Notes |
|---|---|---|
| Schedule registration | Unit | Spy on `cron.schedule`, assert cron expressions without triggering jobs |
| Individual job functions | Unit / Integration | Test the called function directly — not via the scheduler |
