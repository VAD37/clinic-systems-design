/**
 * zalo-delivery.ts — Injectable ZBS template send helper for workflow event handlers.
 *
 * In production: use defaultZaloSend (real Zalo ZBS API).
 * In tests:      inject a mock created with createMockZaloSend().
 *
 * All workflow sends are ZBS templates only (paid per message).
 * Template IDs are hardcoded in shared/zalo/templates.ts — empty string = not yet registered.
 * A missing template ID is logged as WARN and returns null (event proceeds to scheduled next step).
 */

import { sendTemplate }  from "../../shared/zalo/send";
import { TEMPLATE_ID }   from "../../shared/zalo/templates";
import { logger }        from "../../shared/logger";
import { isZaloMockEnabled, MOCK_PHONE, MOCK_UID } from "../../shared/db/zalo-mock";

const SVC = "workflows:zalo-delivery";

/**
 * Maps the workflow-level template name to a registered ZBS template ID.
 * Mirrors TEMPLATE_ID keys in shared/zalo/templates.ts.
 *   "examConfirm" — prescription notification (563442)
 *   "reminder"    — 1-day appointment reminder (appointmentReminder, empty until registered)
 *   "postCheckup" — 3-day post-exam follow-up  (563759)
 */
export type TemplateType = "examConfirm" | "reminder" | "postCheckup";

const WORKFLOW_TEMPLATE: Record<TemplateType, string> = {
  examConfirm:  TEMPLATE_ID.examConfirm,
  reminder:     TEMPLATE_ID.appointmentReminder,
  postCheckup:  TEMPLATE_ID.postCheckup,
};

export type ZaloSendFn = (
  zaloContactId:   string | null,
  phoneNormalized: string | null,
  text:            string,
  templateType?:   TemplateType,
  templateParams?: Record<string, unknown>,
) => Promise<string | null>;

/**
 * Default production sender — ZBS template only (paid per message).
 * Resolves templateType to a hardcoded ID; skips with WARN if ID is empty (not yet registered).
 */
export const defaultZaloSend: ZaloSendFn = async (zaloContactId, phone, text, templateType, templateParams) => {
  // Mock mode: redirect all messages to the test account
  if (await isZaloMockEnabled()) {
    logger.info(SVC, `[MOCK] redirecting send to test account (${MOCK_UID})`);
    zaloContactId = MOCK_UID;
    phone         = MOCK_PHONE;
  }

  if (!phone) {
    logger.warn(SVC, "No phone number — cannot send ZBS template");
    return null;
  }
  if (!templateType) {
    logger.warn(SVC, "No templateType specified — cannot send ZBS template");
    return null;
  }

  const templateId = WORKFLOW_TEMPLATE[templateType];
  if (!templateId) {
    logger.warn(SVC, `ZBS template "${templateType}" has no registered ID — skipping send`);
    return null;
  }

  return sendTemplate(phone, templateId, templateParams ?? {});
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
