/**
 * services/delivery/reconciler.ts — the watermark-bounded delivery reconciler (F4).
 *
 * Derives MISSING `prescription_delivery` events from persisted DB state (a prescription
 * that landed but whose delivery event was never created — e.g. a crash between the
 * prescription upsert and the workflow-event create in incremental-prescription-refresh),
 * and re-drives recently-`failed` events. Runs every 30 min (`cron-reconciler`).
 *
 * ── The #1 correctness property: no historical spam ──────────────────────────────────
 * The candidate scan is bounded by `reconcile_watermark`, which is seeded to the DEPLOY
 * timestamp on first read (shared/db/workflow-state.ts `readOrSeedWatermark`). Because
 * every historical prescription was created BEFORE the first pass runs, the first pass
 * finds zero candidates and sends nothing — the guard that corrects the prior
 * mass-mis-notification incident. The watermark then advances to `passStart − one safety
 * lap` after every pass.
 *
 * ── NOTE-7: the real idempotency backstop is `outbox_messages.dedup_key UNIQUE` ───────
 * NOT the watermark and NOT event-existence. The watermark only bounds HOW FAR BACK the
 * scan looks. Each derived delivery is fired through the SAME `handlePrescriptionDelivery`
 * path the crawler uses (`incremental-prescription-refresh.ts:defaultProcessDeliveryWorkflow`),
 * so a rebuilt intent enqueues the IDENTICAL stable dedup_key
 * `workflow_event:{prescription_code}:prescription_delivery`. `enqueueOutbox`'s
 * `ON CONFLICT (dedup_key) DO NOTHING` then makes a re-derive a no-op if that intent was
 * already enqueued/sent. The handler's producer-side `notifications_enabled` gate is also
 * inherited, so a muted clinic still sends nothing. (Retention hard constraint: outbox +
 * event retention MUST exceed the re-examination window — see docs/operations/data-retention.md.)
 */

import { query } from "../../db/client";
import { logger } from "../../shared/logger";
import { config } from "../../shared/config";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  getPendingEvents,
} from "../../shared/db/workflows";
import { handlePrescriptionDelivery } from "../workflows/handle-prescription-delivery";
import { readOrSeedWatermark, writeWatermark } from "../../shared/db/workflow-state";

const SVC = "cron-reconciler";

/**
 * Pure window math (unit-tested). Advance the watermark to `passStart − one safety lap`
 * so a delivery event upserted at the boundary the pass started is re-examined next pass,
 * not skipped. Kept side-effect-free so it needs no DB or clock to test.
 */
export function nextWatermark(passStartMs: number, safetyLapMs: number): Date {
  return new Date(passStartMs - safetyLapMs);
}

/**
 * Pure watermark decision for a completed pass (unit-tested; no DB, no clock).
 *
 * ── The truncated-batch skip bug (fixed here) ──────────────────────────────────────
 * The candidate scan is `LIMIT batchLimit`. If a multi-day outage leaves MORE than
 * batchLimit eventless prescriptions, one pass backfills only the oldest `batchLimit`.
 * Advancing the watermark to `passStart − safetyLap` in that case would jump it PAST the
 * unprocessed candidates (201+): they'd fall below the watermark forever
 * (`WHERE COALESCE(created_at, first_synced_at) >= watermark`) and their delivery event
 * would never be derived — a silent lost patient message.
 *
 * So: when the scan was TRUNCATED (rows returned === batchLimit, i.e. more may remain),
 * resume AT the detection-time bound of the LAST processed candidate — never higher.
 * The next pass then re-scans from that boundary and picks up the rest. Re-processing the
 * boundary rows is safe: they now have a delivery event (excluded by NOT EXISTS) and the
 * outbox dedup_key makes any re-derive a no-op (NOTE-7). Only when the scan was NOT
 * truncated (everything ≥ watermark was processed) do we advance to `passStart − safetyLap`
 * as before, keeping the in-flight-boundary safety-lap semantics.
 */
export function nextWatermarkAfterPass(opts: {
  truncated:       boolean;
  passStartMs:     number;
  safetyLapMs:     number;
  lastProcessedAt: Date | null;
}): Date {
  if (opts.truncated && opts.lastProcessedAt !== null) {
    // Resume AT the last processed candidate — do not skip past candidates 201+.
    return new Date(opts.lastProcessedAt.getTime());
  }
  return nextWatermark(opts.passStartMs, opts.safetyLapMs);
}

/** One row of the candidate scan — a prescription owed a delivery event. */
type ReconcileCandidate = {
  prescription_code: string;
  patient_code:      string;
  client_id:         string;
  next_exam_date_at: Date | null;
  // COALESCE(created_at, first_synced_at) — the same detection-time bound the watermark
  // filters on. Used as the truncated-batch resume point so no candidate is ever skipped.
  sort_at:           Date;
};

export interface ReconcilePassResult {
  backfilled:          number;   // delivery events derived + fired this pass
  reDriven:            number;   // recently-failed events reset to 'pending'
  watermarkAdvancedTo: Date;     // the new watermark after this pass
}

/**
 * Run one reconcile pass.
 *
 * 1. Read (seeding to `now` on first read) the watermark.
 * 2. Scan for candidate prescriptions: created at/after the watermark, patient has a
 *    client link, and NO existing `prescription_delivery` event. For each, upsert the
 *    workflow, create the event, and fire it through the SAME handler path as the crawler
 *    (so the stable outbox dedup_key — NOTE-7 — makes a re-derive idempotent and the
 *    producer-side mute gate is respected).
 * 3. Advance the watermark to `passStart − safetyLap`.
 * 4. Re-drive recently-`failed` events back to 'pending' (bounded by `failedLookbackDays`
 *    so ancient terminal failures are not resurrected).
 */
export async function runReconcilePass(
  now: Date = new Date(),
  opts: { batchLimit?: number } = {},
): Promise<ReconcilePassResult> {
  const passStart = now;
  const batchLimit = opts.batchLimit ?? config.reconciler.batchLimit;

  // Seeding to now() on first read is what makes the first pass a no-op for history.
  const watermark = await readOrSeedWatermark(passStart.getTime());

  // Candidate scan. The client link is `vietmis_patients.client_id` (the plan's
  // `client_id_via_patient` placeholder), resolved by the same join
  // run-workflow.ts:getPrescriptionInfo uses. COALESCE(created_at, first_synced_at) is the
  // detection-time bound; the watermark=now() seed excludes all history regardless.
  //
  // ORDER BY the SAME COALESCE(created_at, first_synced_at) the watermark filters on (not
  // `created_at NULLS LAST`, which sorted eventless NULL-created rows out of order with the
  // filter): oldest-first, so a truncated batch's last row is the well-defined resume point.
  const res = await query<ReconcileCandidate>(
    `SELECT vp.prescription_code,
            vp.patient_code,
            vpa.client_id,
            vp.next_exam_date_at,
            COALESCE(vp.created_at, vp.first_synced_at) AS sort_at
       FROM vietmis_prescriptions vp
       JOIN vietmis_patients vpa ON vpa.patient_code = vp.patient_code
      WHERE COALESCE(vp.created_at, vp.first_synced_at) >= $1
        AND vpa.client_id IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM patient_workflows pw
            JOIN patient_workflow_events pwe ON pwe.workflow_id = pw.id
           WHERE pw.patient_code       = vp.patient_code
             AND pwe.prescription_code = vp.prescription_code
             AND pwe.event_type        = 'prescription_delivery'
        )
      ORDER BY COALESCE(vp.created_at, vp.first_synced_at)
      LIMIT $2`,
    [watermark, batchLimit],
  );

  let backfilled = 0;
  for (const cand of res.rows) {
    try {
      const workflowId = await upsertPatientWorkflow({
        patientId:   cand.client_id,
        patientCode: cand.patient_code,
      });

      await createWorkflowEvent({
        workflowId,
        prescriptionCode: cand.prescription_code,
        eventType:        "prescription_delivery",
        payload:          { next_exam_date_iso: cand.next_exam_date_at?.toISOString() ?? null },
        scheduledAt:      passStart,
      });

      // Fire through the crawler's exact path: getPendingEvents(limit:1) +
      // handlePrescriptionDelivery. IDENTICAL path ⇒ IDENTICAL outbox dedup_key ⇒
      // idempotent + mute-respecting (NOTE-7).
      const [created] = await getPendingEvents("prescription_delivery", {
        ignoreSchedule:   true,
        prescriptionCode: cand.prescription_code,
        limit:            1,
      });
      if (created) {
        await handlePrescriptionDelivery(created);
        backfilled++;
      }
    } catch (err) {
      // One bad candidate must not abort the pass — log and continue.
      logger.error(SVC, `reconcile candidate ${cand.prescription_code} failed`, { err: String(err) });
    }
  }

  // Advance the watermark — but NEVER past unprocessed candidates. If the scan filled the
  // batch (truncated), more eventless prescriptions may remain beyond it; resume AT the last
  // processed candidate's detection-time bound so the next pass picks up the rest instead of
  // jumping the watermark forward and stranding candidates 201+ forever (the fixed bug).
  const truncated = res.rows.length === batchLimit;
  const lastProcessedAt = res.rows.length > 0 ? res.rows[res.rows.length - 1]!.sort_at : null;
  const advancedTo = nextWatermarkAfterPass({
    truncated,
    passStartMs:     passStart.getTime(),
    safetyLapMs:     config.reconciler.safetyLapMs,
    lastProcessedAt,
  });
  await writeWatermark(advancedTo);

  // Re-drive recently-`failed` events back to 'pending' so the next drain tick retries
  // them. Bounded by failedLookbackDays so ancient terminal failures are NOT resurrected.
  const reDriveRes = await query(
    `UPDATE patient_workflow_events
        SET status = 'pending', executed_at = NULL
      WHERE status = 'failed'
        AND created_at >= now() - make_interval(days => $1)`,
    [config.reconciler.failedLookbackDays],
  );
  const reDriven = reDriveRes.rowCount ?? 0;

  logger.info(SVC, "reconcile pass complete", {
    backfilled,
    reDriven,
    watermarkAdvancedTo: advancedTo.toISOString(),
  });
  return { backfilled, reDriven, watermarkAdvancedTo: advancedTo };
}
