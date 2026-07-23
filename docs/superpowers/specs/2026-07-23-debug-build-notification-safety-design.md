# Debug-build notification safety — design

Status: APPROVED (2026-07-23) · Scope: single implementation plan

## Problem

A debug build runs against a cloned-prod DB carrying real patient `zaloId`/phone
values. Today the debug recipient-reroute lives in the message **producers** (3
workflow handlers + `shared/db/booking.ts`, 5 call sites). That has four defects
against the desired safety contract:

1. **DB pollution.** The reroute rewrites the destination *before* enqueue, so the
   override recipient is baked into the persisted `outbox_messages` row. Debug DB
   state no longer reflects the original patient.
2. **No skip-by-default.** In a debug build with no override set, the real patient
   flows straight through `routeRecipient` → a real send. There is no "log only"
   default.
3. **Implicit gate.** The reroute triggers on *"is an override set"*
   (`routeRecipient`: `if override.zaloId || override.phone`), relying on
   `config.debug.*` being null in release — never an explicit `isDebugBuild` check.
4. **Prod fails silent.** `deriveBuildMode` silently downgrades `BUILD_MODE=debug`
   → release under production. A misconfigured prod deploy boots anyway.

## Requirements

- **R1 — DB purity.** Every persisted value (patient records, prescriptions,
  clients, workflow events, AND `outbox_messages` payload recipient + `customer_name`)
  uses the patient's original name / phone / zalo uid. The debug override never
  touches a DB row.
- **R2 — Debug default = skip + log.** In a debug build the actual Zalo send is
  skipped by default; the intended send is only logged.
- **R3 — Debug send → override only.** When debug sending is explicitly enabled,
  the message is actually sent, but rerouted to the override phone / override zalo
  id. It can never reach the original patient.
- **R4 — Explicit debug gate.** The skip/reroute decision gates on the build toggle
  (`config.app.isDebugBuild`), not on "is an override set".
- **R5 — Release revert.** A non-production release build ignores every debug /
  override env var and behaves exactly as today (original recipient, real send).
- **R6 — Production fail-loud.** Under `NODE_ENV=production`, presence of any debug
  env var (`BUILD_MODE=debug`, `NOTIFY_OVERRIDE_*`, `DEBUG_ZALO_SEND`) throws at
  config load — the process refuses to boot.

## Decisions

- **Debug-send toggle:** a new env var `DEBUG_ZALO_SEND=true` (default false), read
  only in a debug build. Separate from the prod `notifications_enabled` DB row.
- **Prod fail-loud placement:** throw at `config.ts` load (module import), the
  earliest and strongest guarantee — every container refuses to boot.

## Design

**Core move: one debug guard at the single delivery seam** (`services/delivery`),
producers made dumb. Every patient + admin notification funnels through the outbox
delivery worker, so one guard there covers the whole notification surface.

### 1. `shared/config.ts`

- `assertNoDebugEnvInProd(nodeEnv: string, env: Record<string,string|undefined>): void`
  — pure. If `nodeEnv` normalizes to production AND any of `BUILD_MODE==="debug"`,
  `NOTIFY_OVERRIDE_ZALO_ID`, `NOTIFY_OVERRIDE_PHONE`, `NOTIFY_OVERRIDE_EMAIL`,
  `DEBUG_ZALO_SEND` is present (non-empty) → throw an Error naming the offenders.
  Called at module load, before `config` is built.
- New field `config.debug.zaloSendEnabled = _isDebugBuild ? (process.env["DEBUG_ZALO_SEND"] === "true") : false`.

### 2. New `services/delivery/debug-deliver.ts`

- `applyDebugRoute(payload: OutboxPayload, override: {zaloId,phone}): OutboxPayload | null`
  — pure, immutable. Returns a copy of `payload` with the recipient replaced by the
  override. Returns `null` when the override cannot target the payload kind (an
  `oa_text` admin message with a phone-only override has no OA uid → no safe target).
- `makeDebugDeliver(inner: SendFn, opts: {isDebugBuild, sendEnabled, override}): SendFn`
  — wraps the real `deliver`:
  - **release build** (`!isDebugBuild`) → passthrough to `inner` (send original).
  - **debug + `sendEnabled` false** → log `[DEBUG] skip send (DEBUG_ZALO_SEND off)…`,
    return a synthetic message id. No network.
  - **debug + `sendEnabled` true + `applyDebugRoute` non-null** → `inner(rerouted, dedupKey)`.
  - **debug + `sendEnabled` true + `applyDebugRoute` null** → log-skip (no valid
    override target; never fall back to the real recipient), return synthetic id.

A synthetic id makes `decideOutcome` classify the row `sent` → marked sent (fenced),
no retry, no re-drive. The `outbox_messages` row keeps its original recipient (R1).

### 3. `services/delivery/worker.ts`

One change: `const deliver = deps.deliver ?? makeDebugDeliver(defaultDeliver, optsFromConfig())`.
A test-injected `deps.deliver` stays unwrapped (tests target the wrapper directly).

### 4. Producer cleanup

Remove `routeRecipient` from `handle-prescription-delivery.ts`,
`handle-return-reminder.ts`, `handle-post-checkup.ts`, and both call sites in
`shared/db/booking.ts`. Producers enqueue the original recipient. Delete
`shared/notify-route.ts` (the seam moved) and update the now-stale reroute comments.

### 5. Unchanged

`notifications_enabled` gating (producer-side + drain-time `decideGate`) is
orthogonal and runs before the debug wrapper. Admin-notify protection (never contact
the real doctor in a debug stack) is preserved — now via the central guard, which
skips or reroutes admin `oa_text` in debug just like patient messages.

## Out of scope

Ad-hoc ops scripts (`zalo:auth`, contacts linking) that call `shared/zalo/send`
directly, outside the outbox delivery worker. They are not part of the automated
notification pipeline.

## Test plan (TDD)

- `assertNoDebugEnvInProd`: prod + each debug var → throws; prod clean → no throw;
  non-prod (dev) + every debug var set → never throws.
- config wiring: `zaloSendEnabled` true only under debug + `DEBUG_ZALO_SEND=true`;
  false in release.
- `applyDebugRoute`: template payload → recipient replaced; `oa_text` + override
  zaloId → replaced; `oa_text` + phone-only override → null.
- `makeDebugDeliver`: release → passthrough (inner called with original); debug +
  off → inner NOT called, synthetic id; debug + on + override → inner called with
  rerouted payload; debug + on + no/invalid override → inner NOT called, synthetic id.
- Producer tests: assert the enqueued outbox payload carries the ORIGINAL recipient.
- Replace `notify-route.test.ts` / `notify-reroute.test.ts` with `debug-deliver` tests.
