/**
 * F4 — the watermark-bounded delivery reconciler, end to end.
 *
 * The critical guards (plan step 4):
 *   (a) the FIRST pass on a fresh deploy does NOT backfill a historical prescription — the
 *       watermark seeds to now() so everything predating it is excluded (the #1 correctness
 *       property; corrects the prior mass-mis-notification incident);
 *   (b) it DOES backfill a missing delivery event for a NEW prescription created after the
 *       watermark → one event + one outbox row (via the shared F3 handler);
 *   (c) re-deriving is idempotent — the real backstop is outbox_messages.dedup_key UNIQUE
 *       (NOTE-7), so even a forced re-derive enqueues no second row;
 *   (d) a recently-failed event is re-driven to 'pending'; an ancient one is left dead.
 *
 * Uses BN99REC / DT99REC seed codes so it never collides with vietmis data.
 *
 * Run: npx vitest run --project=integration tests/integration/delivery/reconciler.test.ts
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { v7 as uuidv7 } from "uuid";
import { query } from "../../../src/db/client";
import { ensureOutboxTable } from "../../../src/shared/db/outbox";
import { ensureReconcileWatermarkTable, writeWatermark } from "../../../src/shared/db/workflow-state";
import { runReconcilePass } from "../../../src/services/delivery/reconciler";

const PATIENT_PREFIX = "BN99REC";
const PRESC_PREFIX   = "DT99REC";

// ── Seed helpers ──────────────────────────────────────────────────────────────

async function setNotifications(enabled: boolean): Promise<void> {
  await query(
    `INSERT INTO settings (key_name, enabled, description)
     VALUES ('notifications_enabled', $1, 'test')
     ON CONFLICT (key_name) DO UPDATE SET enabled = $1`,
    [enabled],
  );
}

/** Seed a primary client + its vietmis_patients link (the candidate scan needs client_id). */
async function seedClientAndPatient(patientCode: string, phone: string | null = "+84900000001"): Promise<string> {
  const clientId = uuidv7();
  await query(
    `INSERT INTO clients (id, patient_code, full_name, phone_normalized)
     VALUES ($1, $2, 'Reconcile Tester', $3)`,
    [clientId, patientCode, phone],
  );
  await query(
    `INSERT INTO vietmis_patients (patient_code, client_id, full_name, phone_normalized)
     VALUES ($1, $2, 'Reconcile Tester', $3)`,
    [patientCode, clientId, phone],
  );
  return clientId;
}

async function seedPrescription(opts: {
  code:            string;
  patientCode:     string;
  createdAt:       Date | null;
  nextExamDateAt?: Date | null;
}): Promise<void> {
  await query(
    `INSERT INTO vietmis_prescriptions
       (prescription_code, patient_code, created_at, next_exam_date_at, doctor_name, first_synced_at)
     VALUES ($1, $2, $3, $4, 'Dr Reconcile', now())`,
    [opts.code, opts.patientCode, opts.createdAt, opts.nextExamDateAt ?? null],
  );
}

async function seedWorkflow(patientCode: string, clientId: string): Promise<string> {
  const id = uuidv7();
  await query(
    `INSERT INTO patient_workflows (id, patient_id, patient_code) VALUES ($1, $2, $3)`,
    [id, clientId, patientCode],
  );
  return id;
}

async function seedEvent(opts: {
  workflowId: string;
  code:       string;
  status:     string;
  createdAt:  Date;
}): Promise<string> {
  const id = uuidv7();
  await query(
    `INSERT INTO patient_workflow_events
       (id, workflow_id, prescription_code, event_type, status, created_at)
     VALUES ($1, $2, $3, 'prescription_delivery', $4, $5)`,
    [id, opts.workflowId, opts.code, opts.status, opts.createdAt],
  );
  return id;
}

// ── Assertion helpers ─────────────────────────────────────────────────────────

async function outboxCount(prescriptionCode: string): Promise<number> {
  const r = await query<{ n: number }>(
    "SELECT count(*)::int AS n FROM outbox_messages WHERE aggregate_id = $1",
    [prescriptionCode],
  );
  return r.rows[0]!.n;
}

async function deliveryEventCount(prescriptionCode: string): Promise<number> {
  const r = await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM patient_workflow_events
      WHERE prescription_code = $1 AND event_type = 'prescription_delivery'`,
    [prescriptionCode],
  );
  return r.rows[0]!.n;
}

async function eventStatus(prescriptionCode: string): Promise<string> {
  const r = await query<{ status: string }>(
    `SELECT status FROM patient_workflow_events
      WHERE prescription_code = $1 AND event_type = 'prescription_delivery'
      ORDER BY created_at DESC LIMIT 1`,
    [prescriptionCode],
  );
  return r.rows[0]?.status ?? "(missing)";
}

async function cleanup(): Promise<void> {
  await query("DELETE FROM outbox_messages WHERE aggregate_id LIKE $1", [`${PRESC_PREFIX}%`]);
  await query("DELETE FROM patient_workflow_events WHERE prescription_code LIKE $1", [`${PRESC_PREFIX}%`]);
  await query("DELETE FROM patient_workflows WHERE patient_code LIKE $1", [`${PATIENT_PREFIX}%`]);
  await query("DELETE FROM vietmis_prescriptions WHERE patient_code LIKE $1", [`${PATIENT_PREFIX}%`]);
  await query("DELETE FROM vietmis_patients WHERE patient_code LIKE $1", [`${PATIENT_PREFIX}%`]);
  await query("DELETE FROM clients WHERE patient_code LIKE $1", [`${PATIENT_PREFIX}%`]);
  await query("DELETE FROM workflow_state WHERE key = 'reconcile_watermark'");
}

describe("delivery reconciler (F4)", () => {
  beforeAll(async () => {
    await ensureOutboxTable();
    await ensureReconcileWatermarkTable();
  });

  beforeEach(async () => {
    await cleanup();
    await setNotifications(true);
  });

  afterEach(async () => {
    await cleanup();
    // Restore the shared-DB default so sibling integration files still see notifications on.
    await setNotifications(true);
  });

  it("(a) first pass on a fresh deploy does NOT backfill a historical prescription", async () => {
    // Fresh deploy: no watermark row. A 2025 prescription with a client link + no delivery
    // event WOULD be a candidate — except the watermark seeds to now() and excludes it.
    const patientCode = `${PATIENT_PREFIX}OLD`;
    const code        = `${PRESC_PREFIX}OLD01`;
    await seedClientAndPatient(patientCode);
    await seedPrescription({ code, patientCode, createdAt: new Date("2025-01-01T00:00:00Z") });

    const now = new Date();
    const r = await runReconcilePass(now); // seeds watermark = now()

    expect(r.backfilled).toBe(0);                                   // history excluded
    expect(await outboxCount(code)).toBe(0);                        // no notification enqueued
    expect(await deliveryEventCount(code)).toBe(0);                 // no event derived
    // Watermark was seeded to ~now then advanced to now − one 30-min safety lap.
    expect(r.watermarkAdvancedTo.getTime()).toBeLessThanOrEqual(now.getTime());
    expect(r.watermarkAdvancedTo.getTime()).toBeGreaterThan(now.getTime() - 40 * 60_000);
  });

  it("(b) backfills a missing delivery event for a NEW prescription after the watermark", async () => {
    const t0 = new Date();
    await writeWatermark(t0);
    const patientCode = `${PATIENT_PREFIX}NEW`;
    const code        = `${PRESC_PREFIX}NEW01`;
    await seedClientAndPatient(patientCode);
    await seedPrescription({ code, patientCode, createdAt: new Date(t0.getTime() + 60_000) });

    const r = await runReconcilePass(new Date(t0.getTime() + 5 * 60_000));

    expect(r.backfilled).toBe(1);
    expect(await deliveryEventCount(code)).toBe(1);                 // event created …
    expect(await outboxCount(code)).toBe(1);                        // … and enqueued via the F3 handler
    expect(await eventStatus(code)).toBe("done");                  // handler captured the intent
  });

  it("(c) re-deriving is idempotent — the outbox dedup_key is the backstop (NOTE-7)", async () => {
    const t0 = new Date();
    await writeWatermark(t0);
    const patientCode = `${PATIENT_PREFIX}IDEM`;
    const code        = `${PRESC_PREFIX}IDEM01`;
    await seedClientAndPatient(patientCode);
    await seedPrescription({ code, patientCode, createdAt: new Date(t0.getTime() + 60_000) });

    // Pass 1 — derive + enqueue.
    const r1 = await runReconcilePass(new Date(t0.getTime() + 5 * 60_000));
    expect(r1.backfilled).toBe(1);
    expect(await outboxCount(code)).toBe(1);

    // Plain re-run: the delivery event now exists → NOT a candidate → no double-enqueue.
    await writeWatermark(t0);
    const r2 = await runReconcilePass(new Date(t0.getTime() + 6 * 60_000));
    expect(r2.backfilled).toBe(0);
    expect(await outboxCount(code)).toBe(1);

    // Force a re-derive through the dedup_key backstop: delete the event so the candidate
    // scan sees it as missing again, then re-run. The handler re-enqueues the SAME stable
    // dedup_key → ON CONFLICT (dedup_key) DO NOTHING → STILL one outbox row (NOTE-7: the
    // idempotency backstop is the UNIQUE dedup_key, not event-existence and not the watermark).
    await query("DELETE FROM patient_workflow_events WHERE prescription_code = $1", [code]);
    await writeWatermark(t0);
    const r3 = await runReconcilePass(new Date(t0.getTime() + 7 * 60_000));
    expect(r3.backfilled).toBe(1);                                  // event re-created + re-fired …
    expect(await outboxCount(code)).toBe(1);                        // … but NO second outbox row
  });

  it("(e) BUG #1 — a backlog larger than batchLimit is FULLY backfilled across passes (no permanent skip)", async () => {
    // Simulate an outage backlog: several eventless prescriptions, ALL created after the
    // watermark but comfortably OLDER than the 30-min safety lap (so the old code's
    // passStart − safetyLap advance would jump the watermark PAST the unprocessed ones and
    // strand them below the watermark FOREVER). They stay YOUNGER than the handler's 24h
    // stale threshold so each still enqueues an outbox row. The fix resumes the watermark AT
    // the last processed candidate when the batch was truncated, so none is skipped.
    const t0 = new Date(Date.now() - 20 * 3_600_000); // watermark 20h ago
    await writeWatermark(t0);
    const patientCode = `${PATIENT_PREFIX}BACKLOG`;
    await seedClientAndPatient(patientCode);

    // 5 prescriptions at t0 + 30min·(i+1) → ~17.5–19.5h ago: each older than the 30-min
    // safety lap, younger than the 24h stale threshold. Distinct created_at for stable order.
    const codes: string[] = [];
    for (let i = 0; i < 5; i++) {
      const code = `${PRESC_PREFIX}BL${i}`;
      codes.push(code);
      await seedPrescription({
        code,
        patientCode,
        createdAt: new Date(t0.getTime() + (i + 1) * 30 * 60_000),
      });
    }

    const passNow = new Date(); // passStart = now; every candidate is far older than the lap

    // batchLimit = 2 → the 5-row backlog needs 3 passes. Each pass MUST make forward
    // progress and NONE of the 5 may be permanently skipped.
    let totalBackfilled = 0;
    for (let pass = 0; pass < 4; pass++) {
      const r = await runReconcilePass(passNow, { batchLimit: 2 });
      totalBackfilled += r.backfilled;
    }

    // All 5 got a delivery event + exactly one outbox row — nothing stranded below the watermark.
    for (const code of codes) {
      expect(await deliveryEventCount(code)).toBe(1);
      expect(await outboxCount(code)).toBe(1);
    }
    expect(totalBackfilled).toBe(5);
  });

  it("(d) re-drives a recently-failed event; leaves an ancient one dead", async () => {
    const patientCode = `${PATIENT_PREFIX}FAIL`;
    const clientId    = await seedClientAndPatient(patientCode);
    const workflowId  = await seedWorkflow(patientCode, clientId);

    const recentCode  = `${PRESC_PREFIX}FAILNEW`;
    const ancientCode = `${PRESC_PREFIX}FAILOLD`;
    const now = new Date();
    await seedEvent({ workflowId, code: recentCode,  status: "failed", createdAt: now });
    await seedEvent({ workflowId, code: ancientCode, status: "failed", createdAt: new Date(now.getTime() - 30 * 86_400_000) });

    // Watermark in the future so the candidate backfill finds nothing — isolates the re-drive.
    await writeWatermark(new Date(now.getTime() + 3_600_000));
    await runReconcilePass(now);

    expect(await eventStatus(recentCode)).toBe("pending");         // recent failure re-driven
    expect(await eventStatus(ancientCode)).toBe("failed");         // ancient failure left dead
  });
});
