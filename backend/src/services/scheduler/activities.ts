/**
 * cron/activities.ts — Poll job: check vietmis "Các hoạt động mới nhất" for new prescriptions.
 *
 * Algorithm:
 *   1. Get lastSeenActivityCode from clinic_config DB (persisted, survives restarts)
 *   2. Fetch prescription activity items from vietmis (tab t=1)
 *   3. Find DT codes lexicographically greater than lastSeenActivityCode
 *   4. If none new → return
 *   5. For each new code:
 *      a. Check if patient exists in vietmis_patients (may be new)
 *      b. Upsert prescription row + sync client demographics
 *   6. Write new lastSeenActivityCode back to clinic_config
 *
 * Note: this module only orchestrates. Actual crawling is in crawler/activities.ts.
 */

import { fetchPrescriptionActivities } from "../vietmis-crawler/activities";
import { upsertPrescriptionRow }       from "../vietmis-crawler/migrate-prescriptions";
import { syncSingleClient }            from "../db-sync/clients";
import { createWorkflow }              from "../../shared/db/workflows";
import { query }                       from "../../db/client";
import { logger }                      from "../../shared/logger";

const SVC = "cron-activities";

async function getLastSeenCode(): Promise<string | null> {
  const res = await query<{ value: string | null }>(
    "SELECT value FROM clinic_config WHERE key = 'cron_last_seen_activity_code'",
  );
  const val = res.rows[0]?.value;
  return typeof val === "string" ? val : null;
}

async function setLastSeenCode(code: string): Promise<void> {
  await query(
    `INSERT INTO clinic_config (key, value) VALUES ('cron_last_seen_activity_code', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [JSON.stringify(code)],
  );
}

export async function checkAndProcessNewActivities(): Promise<void> {
  const lastSeen = await getLastSeenCode();

  logger.info(SVC, "Checking for new prescription activities", { lastSeen: lastSeen ?? "(none)" });

  // 1. Fetch current activity list from vietmis
  let items;
  try {
    items = await fetchPrescriptionActivities();
  } catch (err) {
    logger.error(SVC, "Failed to fetch activities from vietmis", { err: String(err) });
    return;
  }

  if (items.length === 0) {
    logger.info(SVC, "No activity items returned");
    return;
  }

  // 2. Find new codes (lexicographically greater than lastSeen)
  // DT codes are sortable: DT260225004 > DT260225003
  const newItems = lastSeen
    ? items.filter((item) => item.code > lastSeen)
    : items;  // first run — treat all as new

  const newestCode = items.reduce(
    (max, item) => (item.code > max ? item.code : max),
    items[0]!.code,
  );

  if (newItems.length === 0) {
    logger.info(SVC, "No new activities since last check", { newestCode });
    return;
  }

  logger.info(SVC, `${newItems.length} new activity item(s) detected`, {
    codes: newItems.map((i) => i.code),
  });

  // 3. Process each new prescription + linked patient
  let processed = 0;
  let failed    = 0;

  for (const item of newItems) {
    try {
      const patientRes = await query<{ id: number; client_id: string | null }>(
        "SELECT id, client_id FROM vietmis_patients WHERE patient_code = $1",
        [item.patientId],
      );

      if (patientRes.rows.length === 0) {
        // New patient — daily sync-patients job will handle full profile scrape
        logger.info(SVC, `New patient ${item.patientId} detected — sync-patients job will handle`);
      } else {
        const vp = patientRes.rows[0]!;

        // Upsert prescription (activity data only — no detail scrape)
        await upsertPrescriptionRow({
          prescription_code:  item.code,
          patient_code:       item.patientId,
          row_id:             null,
          reason_for_visit:   null,
          diagnosis:          item.diagnosis || null,
          next_exam_date_raw: null,
          next_exam_date:     null,
          doctor_name:        item.doctor || null,
          created_date_raw:   item.date || null,
          created_at_unix:    null,
          first_synced_at:    new Date(),
          last_synced_at:     new Date(),
          raw_data:           item,
        });

        // Sync client demographics for this patient
        await syncSingleClient(vp.id);

        // Create post_exam workflow (medicine_delivery, scheduled 10 min from now)
        if (vp.client_id) {
          const existing = await query<{ id: string }>(
            `SELECT id FROM patient_workflows
             WHERE patient_id = $1
               AND workflow   = 'post_exam'
               AND metadata->>'prescription_code' = $2
               AND status NOT IN ('done', 'failed')
             LIMIT 1`,
            [vp.client_id, item.code],
          );
          if (existing.rows.length === 0) {
            const scheduledAt = new Date(Date.now() + 10 * 60 * 1000);
            await createWorkflow({
              clientId:    vp.client_id,
              workflow:    "post_exam",
              stage:       "medicine_delivery",
              scheduledAt,
              metadata:    { prescription_code: item.code },
            });
            logger.info(SVC, `Created post_exam workflow for ${item.code} scheduled=${scheduledAt.toISOString()}`);
          }
        }
      }

      processed++;
    } catch (err) {
      failed++;
      logger.error(SVC, `Failed to process activity ${item.code}`, { err: String(err) });
    }
  }

  // 4. Persist new cursor to DB
  await setLastSeenCode(newestCode);

  logger.info(SVC, "Activity check complete", { processed, failed, newestCode });
}
