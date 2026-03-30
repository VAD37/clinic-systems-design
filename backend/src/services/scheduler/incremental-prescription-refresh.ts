import { query } from "../../db/client";
import { logger } from "../../shared/logger";
import { createWorkflow } from "../../shared/db/workflows";
import { getBrowserContext, closeBrowser } from "../vietmis-crawler/browser";
import { getLoggedInPage } from "../vietmis-crawler/auth";
import {
  collectIncrementalPrescriptionRows,
  type IncrementalPrescriptionCollectOpts,
} from "../vietmis-crawler/prescriptions";
import { syncOnePatient, syncOnePrescription } from "../crawler/single";
import { getMaxPrescriptionCode } from "../db-sync/upsert-prescriptions";

const SVC = "cron-prescription-refresh";

const DEFAULT_LIMITS = {
  maxPages: 10,
  maxPatients: 50,
  maxPrescriptions: 100,
};

type PatientLinkRow = {
  id: number;
  client_id: string | null;
};

export type IncrementalPrescriptionRefreshOpts = IncrementalPrescriptionCollectOpts & {
  maxPatients?: number;
};

export type IncrementalPrescriptionRefreshSummary = {
  maxPrescriptionCode: string;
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

async function ensurePostExamWorkflow(
  clientId: string,
  prescriptionCode: string,
): Promise<void> {
  const existing = await query<{ id: string }>(
    `SELECT id FROM patient_workflows
      WHERE patient_id = $1
        AND workflow = 'post_exam'
        AND metadata->>'prescription_code' = $2
        AND status NOT IN ('done', 'failed')
      LIMIT 1`,
    [clientId, prescriptionCode],
  );

  if (existing.rows.length > 0) {
    return;
  }

  const scheduledAt = new Date(Date.now() + 10 * 60 * 1000);
  await createWorkflow({
    clientId,
    workflow: "post_exam",
    stage: "medicine_delivery",
    scheduledAt,
    metadata: { prescription_code: prescriptionCode },
  });
}

export async function runIncrementalPrescriptionRefresh(
  opts: IncrementalPrescriptionRefreshOpts = {},
): Promise<IncrementalPrescriptionRefreshSummary> {
  const limits = {
    maxPages: opts.maxPages ?? DEFAULT_LIMITS.maxPages,
    maxPatients: opts.maxPatients ?? DEFAULT_LIMITS.maxPatients,
    maxRows: opts.maxRows ?? DEFAULT_LIMITS.maxPrescriptions,
  };

  const maxPrescriptionCode = await getMaxPrescriptionCode();
  const summary: IncrementalPrescriptionRefreshSummary = {
    maxPrescriptionCode,
    collectedPrescriptions: 0,
    syncedPatients: 0,
    syncedPrescriptions: 0,
    failed: 0,
    stoppedReason: null,
  };

  logger.info(SVC, "Starting incremental prescription refresh", {
    maxPrescriptionCode,
    limits,
  });

  const context = await getBrowserContext();
  const page = await getLoggedInPage(context);
  const refreshedPatients = new Set<string>();

  try {
    const rows = await collectIncrementalPrescriptionRows(page, maxPrescriptionCode, {
      maxPages: limits.maxPages,
      maxRows: limits.maxRows,
    });

    summary.collectedPrescriptions = rows.length;

    for (const row of rows) {
      const patientCode = row.patient.patientCode;
      const prescriptionCode = row.prescriptionCode;

      if (!patientCode) {
        summary.failed++;
        logger.warn(SVC, `Skipping ${prescriptionCode}: missing patient code in prescription row`);
        continue;
      }

      try {
        if (!refreshedPatients.has(patientCode)) {
          if (refreshedPatients.size >= limits.maxPatients) {
            summary.stoppedReason = `maxPatients:${limits.maxPatients}`;
            logger.warn(SVC, `Stopping incremental refresh after reaching patient cap ${limits.maxPatients}`);
            break;
          }

          await syncOnePatient(page, context, patientCode);
          refreshedPatients.add(patientCode);
          summary.syncedPatients = refreshedPatients.size;
          logger.info(SVC, `Patient refreshed before prescription sync: ${patientCode}`);
        }

        await syncOnePrescription(page, row);
        summary.syncedPrescriptions++;

        const patientLink = await getPatientLink(patientCode);
        if (!patientLink?.client_id) {
          logger.warn(SVC, `Prescription ${prescriptionCode} synced but client link is missing for ${patientCode}`);
          continue;
        }

        await ensurePostExamWorkflow(patientLink.client_id, prescriptionCode);
        logger.info(SVC, `Prescription synced: ${prescriptionCode}`);
      } catch (err) {
        summary.failed++;
        logger.error(SVC, `Failed incremental sync for ${prescriptionCode}`, { err: String(err) });
      }
    }

    logger.info(SVC, "Incremental prescription refresh complete", summary);
    return summary;
  } finally {
    await closeBrowser();
  }
}