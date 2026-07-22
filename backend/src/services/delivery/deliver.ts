/**
 * services/delivery/deliver.ts — Route a validated OutboxPayload to the existing
 * shared/zalo send layer. This is the ONLY place the delivery worker touches the
 * network; the worker's decision logic (worker.ts) stays pure and DB-only by
 * consuming a `SendFn` it can inject in tests.
 *
 * Routing mirrors shared/zalo/templates.ts `dispatch`:
 *   - `oa_text`  → sendText (OA CS free-text)
 *   - `template` with a zaloId → sendTemplateByUid, falling back to the ZBS phone
 *     path on a delivery/permission error (user not following OA, etc.)
 *   - `template` with only a phone → sendTemplate (ZBS)
 *
 * Never import from services/ siblings — this is a thin adapter over shared/zalo.
 */

import { sendText, sendTemplate, sendTemplateByUid } from "../../shared/zalo/send";
import { ZaloApiError } from "../../shared/zalo/errors";
import type { OutboxPayload } from "../../shared/schema";

/**
 * Deliver one payload; resolves to the Zalo message_id, throws ZaloApiError/Error on
 * failure. `dedupKey` is the outbox row's stable dedup_key, threaded to the send layer
 * so a retry of the SAME logical message carries the SAME idempotency token (CRIT-1)
 * and is recorded in the sent-ledger (RISK-3).
 */
export type SendFn = (payload: OutboxPayload, dedupKey: string) => Promise<string>;

/** Production send: routes the payload through shared/zalo with the UID→phone fallback. */
export const defaultDeliver: SendFn = async (payload, dedupKey) => {
  if (payload.kind === "oa_text") {
    return sendText(payload.recipient.zaloId, payload.text, dedupKey);
  }

  const { recipient, templateId, params } = payload;
  if (recipient.zaloId) {
    try {
      return await sendTemplateByUid(recipient.zaloId, templateId, params, dedupKey);
    } catch (err) {
      // UID delivery/permission failure → fall back to the ZBS phone path
      // (mirrors shared/zalo/templates.ts dispatch). Any other error propagates
      // so the worker's decideOutcome can classify it (retry vs dead). The SAME
      // dedupKey rides the fallback so the token/ledger stay stable across paths.
      const isFallback =
        err instanceof ZaloApiError && (err.isDeliveryError || err.isPermissionError);
      if (isFallback && recipient.phone) {
        return sendTemplate(recipient.phone, templateId, params, dedupKey);
      }
      throw err;
    }
  }

  if (!recipient.phone) throw new Error("outbox payload has neither zaloId nor phone");
  return sendTemplate(recipient.phone, templateId, params, dedupKey);
};
