/**
 * incremental-prescription-refresh.ts — the every-5-min heartbeat.
 *
 * Ingestion runs over the browser-free vietmis-http client: the activity gate,
 * prescription-list scan and per-row patient/prescription fetches are all plain
 * authenticated HTTP (no Chromium). Playwright is booted LAZILY and only for the
 * one thing that still needs it — downloading a patient's image/attached files —
 * via a context provider that launches at the first actual download. So the
 * common path (no activity change, or new prescriptions for patients whose
 * assets are unchanged) never starts a browser. This is the production path
 * whose silent Chromium-boot failure once caused a 33-day outage, so it is
 * behaviour-parity with the old browser scan: same steps, same counters, same
 * workflow firing; a login failure still surfaces as a thrown VietmisAuthError
 * ("login rejected" / "login form not found" …) so the login healthcheck catches
 * it via scheduler_run_log.error_msg.
 */

import type { BrowserContext } from "playwright";
import { query } from "../../db/client";
import { logger } from "../../shared/logger";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  hasWorkflowEvent,
  supersedePendingEvents,
  getPendingEvents,
}                          from "../../shared/db/workflows";
import type {
  CrawlerPatientProfile,
  CrawlerPrescriptionDetail,
  CrawlerPrescriptionListRow,
} from "../../shared/schema";
import { runPendingPrescriptionDeliveries } from "../workflows/run-workflow";
import { handlePrescriptionDelivery } from "../workflows/handle-prescription-delivery";
import { getBrowserContext, closeBrowser } from "../vietmis-crawler/browser";
import { getLoggedInPage } from "../vietmis-crawler/auth";
import {
  checkActivityChangedFromItems,
  type ActivityItem,
} from "../vietmis-crawler/activities";
import {
  writeOnePatientProfile,
  writeOnePrescription,
  syncPatientFiles,
  type ContextProvider,
} from "../crawler/single";
import { createVietmisClient, type ActivityTab } from "../vietmis-http";

const SVC = "cron-prescription-refresh";

const DEFAULT_LIMITS = {
  // The old browser path forced the WebForms page-size dropdown to 200 and scanned
  // 10 pages → a ~2000-row newest-first window per run. The HTTP list path does not
  // force page size (server default ≈20/row), so match that row window with a larger
  // page budget: ~20 rows/page × 100 pages ≈ 2000. The activity gate (Step 1) skips
  // scanning entirely on a no-change tick, and the verified per-page early-stop halts
  // at the first fully-known page — so a normal 5-min run still fetches one page; the
  // deep budget only engages on a genuine backlog (e.g. post-outage catch-up).
  maxPages: 100,
  maxPatients: 50,
};

type PatientLinkRow = {
  id: number;
  client_id: string | null;
};

export type IncrementalPrescriptionRefreshOpts = {
  maxPages?: number;
  maxPatients?: number;
};

export type IncrementalPrescriptionRefreshSummary = {
  skipped: boolean;
  collectedPrescriptions: number;
  syncedPatients: number;
  syncedPrescriptions: number;
  failed: number;
  stoppedReason: string | null;
};

/**
 * The slice of the vietmis-http client this job needs. Kept structural so unit
 * tests can inject a mock without a session/browser/network.
 */
export interface IncrementalRefreshClient {
  getActivities(tab?: ActivityTab): Promise<ActivityItem[]>;
  getPatientProfile(code: string): Promise<CrawlerPatientProfile>;
  getPrescriptionDetail(code: string): Promise<CrawlerPrescriptionDetail>;
  scanPrescriptionListPages(
    onPage: (rows: CrawlerPrescriptionListRow[], pageNum: number) => Promise<boolean>,
    opts?: { maxPages?: number },
  ): Promise<void>;
}

/**
 * Injectable dependencies — production defaults wire the real HTTP client + DB
 * writers; tests pass mocks. This is how the orchestration (activity gate, scan,
 * dedup, caps, counters, login-throw) is unit-tested without Postgres or a
 * browser.
 */
export interface IncrementalRefreshDeps {
  client: IncrementalRefreshClient;
  /** Compare the fetched activity feed against the cache; changed → scan. */
  checkActivityChanged: (items: ActivityItem[]) => { changed: boolean };
  /** Bulk-check which prescription codes already exist in the DB. */
  getExistingCodes: (codes: string[]) => Promise<Set<string>>;
  /** Step 0: drain pending prescription_delivery events left from earlier runs. */
  drainPending: () => Promise<{ processed: number }>;
  /** Fetch + upsert one patient (profile write core + lazy image/file downloads). */
  syncPatient: (code: string) => Promise<void>;
  /** Fetch + upsert one prescription (detail + medicines). */
  syncPrescription: (row: CrawlerPrescriptionListRow) => Promise<void>;
  /** The prescription_delivery workflow: upsert → supersede → create → fire. */
  processDeliveryWorkflow: (row: CrawlerPrescriptionListRow) => Promise<void>;
}

async function getPatientLink(patientCode: string): Promise<PatientLinkRow | null> {
  const res = await query<PatientLinkRow>(
    `SELECT id, client_id
       FROM vietmis_patients
      WHERE patient_code = $1`,
    [patientCode],
  );
  return res.rows[0] ?? null;
}

/** Bulk-check which of the given prescription codes already exist in the DB. */
async function getExistingCodes(codes: string[]): Promise<Set<string>> {
  if (codes.length === 0) return new Set();
  const res = await query<{ prescription_code: string }>(
    "SELECT prescription_code FROM vietmis_prescriptions WHERE prescription_code = ANY($1)",
    [codes],
  );
  return new Set(res.rows.map((r) => r.prescription_code));
}

/**
 * The prescription_delivery workflow for one newly-synced prescription —
 * unchanged from the browser path: upsert the patient workflow, supersede stale
 * pending events, and (if not already emitted) create the prescription_delivery
 * event and fire it immediately.
 */
async function defaultProcessDeliveryWorkflow(row: CrawlerPrescriptionListRow): Promise<void> {
  const patientCode      = row.patient.patientCode;
  const prescriptionCode = row.prescriptionCode;

  const patientLink = await getPatientLink(patientCode);
  if (!patientLink?.client_id) {
    logger.warn(SVC, `${prescriptionCode} synced but client link missing for ${patientCode}`);
    return;
  }

  const workflowId = await upsertPatientWorkflow({
    patientId:   patientLink.client_id,
    patientCode,
  });

  await supersedePendingEvents(workflowId, prescriptionCode);

  const alreadyExists = await hasWorkflowEvent(
    workflowId, prescriptionCode, "prescription_delivery",
  );
  if (!alreadyExists) {
    const prescRow = await query<{ next_exam_date_at: Date | null }>(
      "SELECT next_exam_date_at FROM vietmis_prescriptions WHERE prescription_code = $1",
      [prescriptionCode],
    );
    const nextExamDate = prescRow.rows[0]?.next_exam_date_at ?? null;

    await createWorkflowEvent({
      workflowId,
      prescriptionCode,
      eventType:   "prescription_delivery",
      payload:     { next_exam_date_iso: nextExamDate?.toISOString() ?? null },
      scheduledAt: new Date(),
    });
    logger.info(SVC, `prescription_delivery event created for ${prescriptionCode}`);

    // Fire immediately. Only return_reminder + post_checkup are scheduled —
    // prescription_delivery sends right away on detection.
    const [created] = await getPendingEvents("prescription_delivery", {
      ignoreSchedule: true,
      prescriptionCode,
      limit: 1,
    });
    if (created) {
      await handlePrescriptionDelivery(created);
    }
  }
  logger.info(SVC, `Prescription synced: ${prescriptionCode}`);
}

/**
 * Core orchestration over injected deps. Preserves the browser path's observable
 * behaviour exactly: Step 0 drain, Step 1 activity-change gate (skip without
 * scanning when unchanged), Step 2–3 newest-first page scan with bulk dedup,
 * per-page early-stop when fully known, maxPages/maxPatients caps + stoppedReason,
 * and the same summary counters.
 */
async function runWithDeps(
  deps: IncrementalRefreshDeps,
  opts: IncrementalPrescriptionRefreshOpts,
): Promise<IncrementalPrescriptionRefreshSummary> {
  const limits = {
    maxPages:    opts.maxPages    ?? DEFAULT_LIMITS.maxPages,
    maxPatients: opts.maxPatients ?? DEFAULT_LIMITS.maxPatients,
  };

  const summary: IncrementalPrescriptionRefreshSummary = {
    skipped: false,
    collectedPrescriptions: 0,
    syncedPatients: 0,
    syncedPrescriptions: 0,
    failed: 0,
    stoppedReason: null,
  };

  logger.info(SVC, "Starting incremental prescription refresh", { limits });

  const refreshedPatients = new Set<string>();

  // ── Step 0: drain any pending deliveries left over from earlier runs ─────
  // Always runs — even when activity feed shows no change — so events that
  // were created but not fired (e.g., process crash mid-handler) still drain.
  // The fast path below also fires inline on detection, so this is a safety net.
  const drainSummary = await deps.drainPending();
  if (drainSummary.processed > 0) {
    logger.info(SVC, "drained pending prescription_delivery events", drainSummary);
  }

  // ── Step 1: check activity feed for changes (HTTP — no browser) ─────────
  // getActivities logs in / re-auths as needed; a login failure throws a
  // VietmisAuthError that propagates → run fails → login healthcheck catches it.
  const activities = await deps.client.getActivities(1);
  const { changed } = deps.checkActivityChanged(activities);
  if (!changed) {
    summary.skipped = true;
    logger.info(SVC, "No activity change detected — skipping prescription scan");
    return summary;
  }

  // ── Step 2–3: page-by-page scan with bulk DB check (HTTP viewstate) ──────
  // getActivities above already validated the session, so the scan reuses it.
  await deps.client.scanPrescriptionListPages(async (rows, pageNum) => {
    const codes = rows.map((r) => r.prescriptionCode);
    const existingCodes = await deps.getExistingCodes(codes);
    const newRows = rows.filter((r) => !existingCodes.has(r.prescriptionCode));

    summary.collectedPrescriptions += rows.length;

    // No "/total" denominator: the HTTP list path does not know the server's total
    // page count up front (the old browser path read it from the pager UI), and the
    // maxPages cap is a deep backlog budget, not the expected page count.
    logger.info(SVC, `Page ${pageNum}: ${rows.length} row(s), ${newRows.length} new`);

    // Process all new rows on this page
    for (const row of newRows) {
      const patientCode      = row.patient.patientCode;
      const prescriptionCode = row.prescriptionCode;

      if (!patientCode) {
        summary.failed++;
        logger.warn(SVC, `Skipping ${prescriptionCode}: missing patient code`);
        continue;
      }

      try {
        if (!refreshedPatients.has(patientCode)) {
          if (refreshedPatients.size >= limits.maxPatients) {
            summary.stoppedReason = `maxPatients:${limits.maxPatients}`;
            logger.warn(SVC, `Patient cap ${limits.maxPatients} reached — stopping`);
            break;
          }
          await deps.syncPatient(patientCode);
          refreshedPatients.add(patientCode);
          summary.syncedPatients = refreshedPatients.size;
          logger.info(SVC, `Patient refreshed: ${patientCode}`);
        }

        await deps.syncPrescription(row);
        summary.syncedPrescriptions++;

        await deps.processDeliveryWorkflow(row);
      } catch (err) {
        summary.failed++;
        logger.error(SVC, `Failed sync for ${prescriptionCode}`, { err: String(err) });
      }
    }

    // Stop paginating when the maxPatients cap tripped, or when the entire page
    // was already in DB — no older rows will be new either (list is newest-first).
    if (summary.stoppedReason) return true;
    if (newRows.length === 0) {
      logger.info(SVC, `Page ${pageNum} fully known in DB — stopping pagination`);
      return true;
    }
    return false;
  }, { maxPages: limits.maxPages });

  logger.info(SVC, "Incremental prescription refresh complete", summary);
  return summary;
}

/**
 * Production entrypoint. Builds the default deps (real HTTP client + DB writers)
 * and runs the core. A single, lazily-launched BrowserContext backs patient
 * image/file downloads and is torn down in `finally` — it only ever launches if
 * a download actually has to run this cycle.
 *
 * `depsOverride` is for tests only.
 */
export async function runIncrementalPrescriptionRefresh(
  opts: IncrementalPrescriptionRefreshOpts = {},
  depsOverride?: Partial<IncrementalRefreshDeps>,
): Promise<IncrementalPrescriptionRefreshSummary> {
  // Lazy, at-most-once browser context — the ONLY remaining Chromium use on this
  // path, and only for downloads. getContext launches on first call; if it never
  // gets called (no change, or all assets unchanged), no browser is booted.
  let browserContext: BrowserContext | null = null;
  const getContext: ContextProvider = async () => {
    if (!browserContext) {
      browserContext = await getBrowserContext();
      // Authenticate the context so context.request downloads carry the session.
      await getLoggedInPage(browserContext);
    }
    return browserContext;
  };

  const client = depsOverride?.client ?? createVietmisClient();

  const deps: IncrementalRefreshDeps = {
    client,
    checkActivityChanged: depsOverride?.checkActivityChanged ?? checkActivityChangedFromItems,
    getExistingCodes: depsOverride?.getExistingCodes ?? getExistingCodes,
    drainPending: depsOverride?.drainPending ?? runPendingPrescriptionDeliveries,
    syncPatient:
      depsOverride?.syncPatient ??
      (async (code: string): Promise<void> => {
        const profile = await client.getPatientProfile(code);
        const { clientId } = await writeOnePatientProfile(profile, code);
        await syncPatientFiles(getContext, profile, code, clientId);
      }),
    syncPrescription:
      depsOverride?.syncPrescription ??
      (async (row: CrawlerPrescriptionListRow): Promise<void> => {
        const detail = await client.getPrescriptionDetail(row.prescriptionCode);
        await writeOnePrescription(row, detail);
      }),
    processDeliveryWorkflow: depsOverride?.processDeliveryWorkflow ?? defaultProcessDeliveryWorkflow,
  };

  try {
    return await runWithDeps(deps, opts);
  } finally {
    if (browserContext) await closeBrowser();
  }
}
