/**
 * cron/activities.ts — Light job: poll vietmis "Các hoạt động mới nhất" for new prescriptions.
 *
 * Algorithm:
 *   1. Get lastSeenActivityCode from appCache (persisted across restarts)
 *   2. Fetch prescription activity items from vietmis (tab t=1)
 *   3. Find DT codes lexicographically greater than lastSeenActivityCode
 *   4. If none new → update cache as "skipped", return
 *   5. For each new code:
 *      a. Check if patient exists in vietmis_patients (may be new)
 *      b. If patient is new or prescription is new → targeted vietmis crawl
 *      c. syncSingleClient() to push updated data into clients table
 *   6. Update appCache with new lastSeenActivityCode
 *
 * Note: this module only orchestrates. Actual crawling is in crawler/activities.ts.
 * Prescription upsert reuses migrate-prescriptions.ts logic.
 */

import { fetchPrescriptionActivities }      from "../crawler/activities";
import { upsertPrescriptionRow }            from "../crawler/migrate-prescriptions";
import { syncSingleClient }                 from "../sync/clients";
import { appCache }                     from "../../shared/cache-file";
import { query }                        from "../../db/client";
import { logger }                       from "../../shared/logger";

const SVC = "cron-activities";

export async function checkAndProcessNewActivities(): Promise<void> {
  const cache = appCache.get();
  const lastSeen = cache.jobs["cron-light-activities"].lastSeenActivityCode;

  logger.info(SVC, "Checking for new prescription activities", { lastSeen: lastSeen ?? "(none)" });

  // 1. Fetch current activity list from vietmis
  let items;
  try {
    items = await fetchPrescriptionActivities();
  } catch (err) {
    logger.error(SVC, "Failed to fetch activities from vietmis", { err: String(err) });
    await appCache.patch((c) => {
      c.jobs["cron-light-activities"].lastRunAt  = new Date().toISOString();
      c.jobs["cron-light-activities"].lastStatus = "error";
    });
    return;
  }

  if (items.length === 0) {
    logger.info(SVC, "No activity items returned");
    await appCache.patch((c) => {
      c.jobs["cron-light-activities"].lastRunAt  = new Date().toISOString();
      c.jobs["cron-light-activities"].lastStatus = "skipped";
    });
    return;
  }

  // 2. Find new codes (lexicographically greater than lastSeen)
  // DT codes are sortable: DT260225004 > DT260225003
  const newItems = lastSeen
    ? items.filter((item) => item.code > lastSeen)
    : items;  // first run — treat all as new

  const newestCode = items.reduce((max, item) =>
    item.code > max ? item.code : max, items[0]!.code,
  );

  if (newItems.length === 0) {
    logger.info(SVC, "No new activities since last check", { newestCode });
    await appCache.patch((c) => {
      c.jobs["cron-light-activities"].lastRunAt            = new Date().toISOString();
      c.jobs["cron-light-activities"].lastStatus           = "skipped";
      c.jobs["cron-light-activities"].lastSeenActivityCode = newestCode;
    });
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
      // a. Check if patient exists in vietmis_patients
      const patientRes = await query<{ id: number }>(
        "SELECT id FROM vietmis_patients WHERE patient_code = $1",
        [item.patientId],
      );

      if (patientRes.rows.length === 0) {
        // New patient — skip detailed upsert here; heavy job will pick them up.
        // We still note the prescription so the code advances.
        logger.info(SVC, `New patient ${item.patientId} detected — heavy job will handle full sync`);
      } else {
        const vietmisPatientId = patientRes.rows[0]!.id;

        // b. Upsert prescription (code + patient ref only — no detail scrape here)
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

        // c. Sync client demographics
        await syncSingleClient(vietmisPatientId);
      }

      processed++;
    } catch (err) {
      failed++;
      logger.error(SVC, `Failed to process activity ${item.code}`, { err: String(err) });
    }
  }

  // 4. Update cache
  await appCache.patch((c) => {
    c.jobs["cron-light-activities"].lastRunAt            = new Date().toISOString();
    c.jobs["cron-light-activities"].lastStatus           = failed > 0 ? "error" : "ok";
    c.jobs["cron-light-activities"].lastSeenActivityCode = newestCode;
  });

  logger.info(SVC, "Activity check complete", { processed, failed, newestCode });
}
