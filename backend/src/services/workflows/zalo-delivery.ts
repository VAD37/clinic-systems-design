/**
 * zalo-delivery.ts — Injectable Zalo send helper for workflow event handlers.
 *
 * In production: use defaultZaloSend (real Zalo API).
 * In tests:      inject a mock created with createMockZaloSend().
 *
 * TODO: replace defaultZaloSend with actual Zalo integration once OA number is confirmed.
 */

import { sendText, sendTemplate } from "../../shared/zalo/send";
import { config }                 from "../../shared/config";
import { logger }                 from "../../shared/logger";

const SVC = "workflows:zalo-delivery";

export type ZaloSendFn = (
  zaloContactId:   string | null,
  phoneNormalized: string | null,
  text:            string,
) => Promise<string | null>;

/**
 * Default production sender.
 * 1. Direct OA text if patient has a linked zalo_contact_id.
 * 2. ZBS template fallback if phone only.
 * 3. Returns null if no contact info.
 */
export const defaultZaloSend: ZaloSendFn = async (zaloContactId, phone, text) => {
  if (zaloContactId) {
    return sendText(zaloContactId, text);
  }
  if (phone) {
    // TODO: confirm ZBS template ID supports a free-form "message" param
    return sendTemplate(phone, config.zalo.zbsTemplateId(), { message: text });
  }
  return null;
};

/**
 * Mock sender for unit tests. Logs the call and returns a deterministic fake message_id.
 * Pass in a shared array — it will receive all sent messages for assertion.
 */
export function createMockZaloSend(
  sent: Array<{ to: string | null; text: string }>,
): ZaloSendFn {
  return async (zaloContactId, phone, text) => {
    const to = zaloContactId ?? phone;
    sent.push({ to, text });
    logger.info(SVC, `[MOCK] would send to ${to ?? "NO_CONTACT"}: ${text.slice(0, 60)}...`);
    return `mock-msg-${Date.now()}`;
  };
}
