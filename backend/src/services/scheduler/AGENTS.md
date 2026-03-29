# services/scheduler — Cron Trigger Orchestration

Scheduled background jobs. `startCronScheduler()` is called once at server boot from [src/index.ts](../../../index.ts).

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

**Scaffold only.** No production jobs registered.

| Planned job | Calls | Phase |
|---|---|---|
| Daily patient refresh | [crawler/refresh-patients.ts](../crawler/refresh-patients.ts) | 2 |
| Daily reminder sends via Zalo OA | Zalo API client (not built) | 3 |

---

## Testing

| What | Level | Notes |
|---|---|---|
| Schedule registration | Unit | Spy on `cron.schedule`, assert cron expressions without triggering jobs |
| Individual job functions | Unit / Integration | Test the called function directly — not via the scheduler |
