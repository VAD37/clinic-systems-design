---
name: workflows-service
description: Service contract for patient workflow runners — STUB pending rewrite; the previous body described a file map and state model that do not exist.
---

# Workflows Service

> Status: STALE — DO NOT TRUST the previous versions of this doc. Full rewrite pending
> (resilience-roadmap Task A.6). Until then trust the source in
> `backend/src/services/workflows/` (and its `AGENTS.md`) and `CLAUDE.md`.

The prior body of this doc was fiction: its file map (`post-exam.ts`, `admin-digest.ts`)
matched zero real files, it named `patient_workflows` as the source of truth for state,
and it omitted the `notifications_enabled` gate.

## The 5-line truth (verified 2026-07-21 against `backend/src/services/workflows/`)

1. **Real files:** `run-workflow.ts` (runners the scheduler calls:
   `runPendingReturnReminders`, `runPendingPostCheckups`, `runPendingPrescriptionDeliveries`),
   `handle-prescription-delivery.ts`, `handle-return-reminder.ts`, `handle-post-checkup.ts`
   (the three event handlers), `zalo-delivery.ts` (send-path selection),
   `message-formatters.ts`, `event-schemas.ts`.
2. **State lives in `patient_workflow_events`** — workflow state is derived by querying
   events (see `backend/src/db/schema.sql`); `patient_workflows` is the parent row, not
   the state machine, and `clients.tags` is at best a derived cache.
3. Each handler is gated by the single `notifications_enabled` settings row: when off,
   the event is marked `skipped` and no message is sent (the cycle is still recorded).
4. Dedup: events are unique per `(workflow_id, prescription_code, event_type)`; stale
   pending events are superseded by `supersedePendingEvents`.
5. Full rewrite pending; trust the `services/workflows/` source and `CLAUDE.md`.
