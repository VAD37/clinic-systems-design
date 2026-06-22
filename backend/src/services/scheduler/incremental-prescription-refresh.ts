import { query } from "../../db/client";
import { logger } from "../../shared/logger";
import {
  upsertPatientWorkflow,
  createWorkflowEvent,
  hasWorkflowEvent,
  supersedePendingEvents,
  getPendingEvents,
}                          from "../../shared/db/workflows";
import { runPendingPrescriptionDeliveries } from "../workflows/run-workflow";
import { handlePrescriptionDelivery } from "../workflows/handle-prescription-delivery";
import { getBrowserContext, closeBrowser } from "../vietmis-crawler/browser";
import { getLoggedInPage } from "../vietmis-crawler/auth";
import {
  goToPrescriptionListPage,
  extractPrescriptionListRows,
} from "../vietmis-crawler/prescriptions";
import {
  setMaxPageSize,
  getPageCount,
  goToPage,
} from "../vietmis-crawler/page-helpers";
import { checkActivityChanged } from "../vietmis-crawler/activities";
import { syncOnePatient, syncOnePrescription } from "../crawler/single";

const SVC = "cron-prescription-refresh";

const DEFAULT_LIMITS = {
  maxPages: 10,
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

export async function runIncrementalPrescriptionRefresh(
  opts: IncrementalPrescriptionRefreshOpts = {},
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

  try {
    // Browser acquisition lives INSIDE the try so the finally always tears it
    // down — previously these sat outside, leaking Chromium on any error/hang.
    const context = await getBrowserContext();
    const page = await getLoggedInPage(context);

    // ── Step 0: drain any pending deliveries left over from earlier runs ─────
    // Always runs — even when activity feed shows no change — so events that
    // were created but not fired (e.g., process crash mid-handler) still drain.
    // The fast path below also fires inline on detection, so this is a safety net.
    const drainSummary = await runPendingPrescriptionDeliveries();
    if (drainSummary.processed > 0) {
      logger.info(SVC, "drained pending prescription_delivery events", drainSummary);
    }

    // ── Step 1: check activity feed for changes ─────────────────────────────
    const { changed } = await checkActivityChanged(page);
    if (!changed) {
      summary.skipped = true;
      logger.info(SVC, "No activity change detected — skipping prescription scan");
      return summary;
    }

    // ── Step 2: navigate to prescription list (preserve 7-day/newest default) ─
    await goToPrescriptionListPage(page);
    await setMaxPageSize(page, SVC);

    const totalPages = await getPageCount(page);
    const maxPages = Math.min(limits.maxPages, totalPages);

    logger.info(SVC, `Scanning ${maxPages}/${totalPages} page(s) for new prescriptions`);

    // ── Step 3: page-by-page scan with bulk DB check ────────────────────────
    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
      if (pageNum > 1) {
        await goToPage(page, pageNum);
      }

      const rows = await extractPrescriptionListRows(page);
      if (rows.length === 0) break;

      const codes = rows.map((r) => r.prescriptionCode);
      const existingCodes = await getExistingCodes(codes);
      const newRows = rows.filter((r) => !existingCodes.has(r.prescriptionCode));

      summary.collectedPrescriptions += rows.length;

      logger.info(SVC, `Page ${pageNum}/${maxPages}: ${rows.length} row(s), ${newRows.length} new`);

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
            await syncOnePatient(page, context, patientCode);
            refreshedPatients.add(patientCode);
            summary.syncedPatients = refreshedPatients.size;
            logger.info(SVC, `Patient refreshed: ${patientCode}`);
          }

          await syncOnePrescription(page, row);
          summary.syncedPrescriptions++;

          const patientLink = await getPatientLink(patientCode);
          if (!patientLink?.client_id) {
            logger.warn(SVC, `${prescriptionCode} synced but client link missing for ${patientCode}`);
            continue;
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
        } catch (err) {
          summary.failed++;
          logger.error(SVC, `Failed sync for ${prescriptionCode}`, { err: String(err) });
        }
      }

      // Stop paginating when the entire page was already in DB — no older rows
      // will be new either (list is newest-first by default).
      if (summary.stoppedReason) break;
      if (newRows.length === 0) {
        logger.info(SVC, `Page ${pageNum} fully known in DB — stopping pagination`);
        break;
      }
    }

    logger.info(SVC, "Incremental prescription refresh complete", summary);
    return summary;
  } finally {
    await closeBrowser();
  }
}