---
name: workflows-service
description: Service contract for patient workflow runners — implements the patient journey state machine, triggered by scheduler, never runs on its own timer.
---

# Workflows Service

Business logic layer. Implements the patient journey state machine.
Triggered by `services/scheduler/` — never runs on its own timer.
Reads workflow state from `patient_workflows` (DB) and `clients.tags` (fast index).

---

## Dependency rules

```
workflows/ → shared/zalo/   (send messages)
workflows/ → shared/db/     (advance stages, query pending workflows)
workflows/ → db-sync/       (refresh patient/client data)
scheduler/ → workflows/     (one-way: scheduler calls runners)
```

Never import from `scheduler/` or `zalo/` (service layer).

---

## File map

| File | Purpose |
|---|---|
| `post-exam.ts` | Post-examination workflow stage runner |
| `admin-digest.ts` | Daily admin summary generator |

---

## Workflow: `post_exam`

### Stages (in order)

| Stage | Trigger | Action | Next stage |
|---|---|---|---|
| `new_import` | New prescription detected | Created by incremental-prescription-refresh.ts | `medicine_delivery` (immediate) |
| `medicine_delivery` | `scheduled_at = prescription_time + 10 min` | Refresh data from vietmis → send medicine list via Zalo/ZBS | `return_reminder` |
| `return_reminder` | `scheduled_at = next_exam_date - 1 day` | Send appointment reminder | `post_checkup` |
| `post_checkup` | `scheduled_at = next_exam_date + 3 days` | Send follow-up question → await chatbot reply | `done` |

### Tag format on `clients.tags`

```
'post_exam_medicine_delivery_pending'
'post_exam_return_reminder_pending'
'post_exam_post_checkup_pending'
```

Tags are set when a workflow row is created/advanced, cleared when it completes/fails.
Source of truth is always `patient_workflows` — tags are a fast-scan cache only.

### `metadata` fields per stage

| Stage | Fields |
|---|---|
| `medicine_delivery` | `prescription_code`, `next_exam_date_unix` |
| `return_reminder` | `prescription_code`, `next_exam_date_unix` |
| `post_checkup` | `awaiting_response: boolean`, `admin_note?: string` |
| any | `error?: string`, `retry_count?: number`, `zalo_msg_id?: string` |

### Zalo delivery modes (cheapest first)

1. **Zalo text** — patient has a linked `zalo_contact_id` → **free** (requires 48h CS window)
2. **ZBS template via SĐT** — patient has a phone but no OA connection → **paid per message**
3. **Skip + log** — no phone number (log warning, don't fail the workflow)

**Cost rationale:** Direct OA text messaging (`sendText`) is free under Zalo's standard OA tier, while ZBS template messages (`sendTemplate`) incur a per-message charge. The `defaultZaloSend()` function in `zalo-delivery.ts` implements this preference: it tries `sendText` first when a `zaloContactId` is available, then falls back to `sendTemplate` with the appropriate template type.

To convert a ZBS-only patient to free messaging, the patient must follow the clinic's Official Account. Once they do, `lookupByPhone()` finds their UUID and `linkToClient()` associates it with their record.

---

## Stage runner contract

Each stage function signature:

```typescript
async function handleMedicineDelivery(row: WorkflowWithClient): Promise<void>
// - marks status='running' at start
// - on success: calls shared/db/workflows.advanceStage()
// - on failure: calls shared/db/workflows.failStage()
// - never throws — errors are caught and persisted to metadata
```
