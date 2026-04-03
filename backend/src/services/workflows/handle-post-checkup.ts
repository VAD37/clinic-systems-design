/**
 * handle-post-checkup.ts — Fires a post_checkup event.
 *
 * Respects workflow_post_exam_enabled config flag:
 *   enabled=false → marks event skipped (no message sent, cycle still recorded)
 *   enabled=true  → sends follow-up message and marks done
 *
 * This is the final event in a prescription cycle — no next event is created.
 */

import { logger }                         from "../../shared/logger";
import {
  markEventRunning,
  markEventDone,
  markEventFailed,
  markEventSkipped,
}                                         from "../../shared/db/workflows";
import type { WorkflowEventWithPatient }  from "../../shared/db/workflows";
import { formatPostCheckup }              from "./message-formatters";
import { defaultZaloSend, type ZaloSendFn } from "./zalo-delivery";

const SVC = "workflow:post-checkup";

export async function handlePostCheckup(
  event:   WorkflowEventWithPatient,
  opts: {
    enabled:   boolean;
    zaloSend?: ZaloSendFn;
  },
): Promise<void> {
  const zaloSend = opts.zaloSend ?? defaultZaloSend;

  await markEventRunning(event.id);

  if (!opts.enabled) {
    await markEventSkipped(event.id);
    logger.info(SVC, `${event.id} skipped — post_checkup disabled via config`);
    return;
  }

  try {
    const text  = formatPostCheckup(event.client_full_name);
    const msgId = await zaloSend(
      event.client_zalo_contact_id,
      event.client_phone_normalized,
      text,
    );

    if (msgId === null) {
      logger.warn(SVC, `${event.id} skipped: no contact info for patient_id=${event.patient_id}`);
      await markEventFailed(event.id, "no zalo contact or phone");
      return;
    }

    await markEventDone(event.id);
    logger.info(SVC, `${event.id} done — post-checkup sent, cycle complete`, { msgId });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await markEventFailed(event.id, error);
    logger.error(SVC, `${event.id} failed: ${error}`);
  }
}
