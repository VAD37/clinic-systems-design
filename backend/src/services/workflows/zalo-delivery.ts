/**
 * zalo-delivery.ts — Injectable Zalo send helper for workflow event handlers.
 *
 * In production: use defaultZaloSend (real Zalo API).
 * In tests:      inject a mock created with createMockZaloSend().
 *
 * Delivery priority (cheapest first):
 *   1. Direct OA text — free (requires OA follow + 48h CS window)
 *   2. ZBS template via phone — paid per message (fallback)
 *   3. Skip + log — no contact info
 */

import { sendText, sendTemplate } from "../../shared/zalo/send";
import { readTemplates }          from "../../shared/zalo/auth";
import { logger }                 from "../../shared/logger";
import { isZaloMockEnabled, MOCK_PHONE, MOCK_UID } from "../../shared/db/zalo-mock";

const SVC = "workflows:zalo-delivery";

export type TemplateType = "prescription_table" | "prescription_short" | "prescription_extra" | "reminder" | "postCheckup";

export type ZaloSendFn = (
  zaloContactId:   string | null,
  phoneNormalized: string | null,
  text:            string,
  templateType?:   TemplateType,
  templateParams?: Record<string, unknown>,
) => Promise<string | null>;

/**
 * Default production sender.
 * 1. Direct OA text if patient has a linked zalo_contact_id (free).
 * 2. ZBS template fallback if phone only (paid per message).
 * 3. Returns null if no contact info.
 */
export const defaultZaloSend: ZaloSendFn = async (zaloContactId, phone, text, templateType, templateParams) => {
  // Mock mode: redirect all messages to the test account
  if (await isZaloMockEnabled()) {
    logger.info(SVC, `[MOCK] redirecting send to test account (${MOCK_UID})`);
    zaloContactId = MOCK_UID;
    phone         = MOCK_PHONE;
  }

  if (zaloContactId) {
    return sendText(zaloContactId, text);
  }
  if (phone && templateType) {
    const templates = await readTemplates();
    const templateId = templates[templateType];
    if (!templateId) {
      logger.warn(SVC, `No ZBS template ID for "${templateType}" — cannot send via phone`);
      return null;
    }
    return sendTemplate(phone, templateId, templateParams ?? { message: text });
  }
  if (phone) {
    logger.warn(SVC, "Phone available but no templateType specified — cannot send ZBS template");
    return null;
  }
  return null;
};

/**
 * Mock sender for unit tests. Logs the call and returns a deterministic fake message_id.
 * Pass in a shared array — it will receive all sent messages for assertion.
 */
export function createMockZaloSend(
  sent: Array<{ to: string | null; text: string; templateType?: TemplateType; templateParams?: Record<string, unknown> }>,
): ZaloSendFn {
  return async (zaloContactId, phone, text, templateType, templateParams) => {
    const to = zaloContactId ?? phone;
    sent.push({ to, text, templateType, templateParams });
    logger.info(SVC, `[MOCK] would send to ${to ?? "NO_CONTACT"}: ${text.slice(0, 60)}...`);
    return `mock-msg-${Date.now()}`;
  };
}
