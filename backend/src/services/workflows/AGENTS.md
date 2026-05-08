# services/workflows — Patient Workflow Runners

## Role

Business logic layer. Implements the patient journey state machine.
Triggered by `services/scheduler/` — never runs on its own timer.
State lives in `patient_workflow_events` (append-only); `clients.tags` is a derived fast-scan cache.

## Dependency Rules

```
workflows/ → shared/zalo/   (send messages)
workflows/ → shared/db/     (advance events, query pending events, notifications flag)
workflows/ → db-sync/       (refresh patient/client data)
scheduler/ → workflows/     (one-way: scheduler calls runners)
```

Never import from `scheduler/` or `zalo/` (service layer).

## Files

| File | Purpose |
|---|---|
| `run-workflow.ts` | Per-event-type runners called by scheduler + manual trigger |
| `handle-prescription-delivery.ts` | Stage 1 — sends prescription notification |
| `handle-return-reminder.ts` | Stage 2 — sends 1-day-before reminder |
| `handle-post-checkup.ts` | Stage 3 — sends 3-day-after follow-up |
| `event-schemas.ts` | Per-event-type payload schemas + parsers |
| `message-formatters.ts` | Vietnamese message text + ZBS template params |
| `zalo-delivery.ts` | Injectable ZBS template send helper |

## Workflow: `post_exam`

### Stages (in order)

| Event type | Trigger | Action | Next event |
|---|---|---|---|
| `prescription_delivery` | New prescription detected by incremental-prescription-refresh | Send prescription notification (ZBS template `examConfirm`) | `return_reminder` |
| `return_reminder` | `scheduled_at = next_exam_date - 1 day` | Send appointment reminder (ZBS template `postCheckup`) | `post_checkup` |
| `post_checkup` | `scheduled_at = next_exam_date + 3 days` | Send follow-up message (ZBS template `postCheckup`) | (cycle done) |

## Notification gating

Every send-handler checks `notifications_enabled` from the `settings` table via `shared/db/notifications.ts`. Off → event is marked `skipped` (cycle still recorded), no message goes out.

This is the only feature toggle. There are no per-stage flags.

## Stage Handler Contract

Each handler signature:
```typescript
async function handleX(event: WorkflowEventWithPatient, zaloSend?: ZaloSendFn): Promise<void>
// - marks event status='running' at start
// - reads notifications_enabled — if off, marks 'skipped' and returns
// - on success: marks 'done' and creates the next event (if any)
// - on failure: marks 'failed' with error message
// - never throws — errors are caught and persisted
```

## Zalo delivery

All sends go through ZBS templates (paid). Template IDs hardcoded in `shared/zalo/templates.ts`:

| Workflow type | Template name | ID |
|---|---|---|
| `examConfirm` | "Thông Báo Sau Khám" | 563442 |
| `postCheckup` | "Chăm Sóc & Thăm Hỏi Sức Khỏe" | 563759 |
| `appointmentReminder` | "Nhắc lịch khám trước 1 ngày v2" | (unregistered) |

Recipient routing (`shared/zalo/templates.ts:dispatch`):
1. If `zaloId` present → `sendTemplateByUid` (OA UID path)
2. Otherwise → `sendTemplate` (ZBS phone path)
3. UID failure with delivery/permission error → fall back to ZBS phone path
