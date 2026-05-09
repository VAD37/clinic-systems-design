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
 * Empty-param guard — mirrors assertAllFields in shared/zalo/templates.ts so empty
 * strings can never reach ZBS. ZBS DATE-typed params (type 11) reject empty/null
 * with -1124, and STRING params silently produce broken messages. Returns the
 * names of empty fields for logging; empty array means clean.
 */
function findEmptyParams(params: Record<string, unknown>): string[] {
  return Object.entries(params)
    .filter(([, v]) => v === null || v === undefined || (typeof v === "string" && v.trim() === ""))
    .map(([k]) => k);
}

/**
 * Default production sender — ZBS template only (paid per message).
 * Resolves templateType to a hardcoded ID; skips with WARN if ID is empty (not yet registered).
 *
 * F3: pre-flight guard — refuses to send if any template param is null/undefined/
 * empty. Caller (handler) sees null and marks the event failed. This prevents
 * empty DATE fields (type 11) from triggering Zalo -1124 silently mid-batch.
 */
export const defaultZaloSend: ZaloSendFn = async (zaloContactId, phone, text, templateType, templateParams) => {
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

  const params = templateParams ?? {};
  const empty = findEmptyParams(params);
  if (empty.length > 0) {
    logger.warn(
      SVC,
      `ZBS template "${templateType}" — refusing to send: empty params [${empty.join(", ")}]`,
      { templateId },
    );
    return null;
  }

  return sendTemplate(phone, templateId, params);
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
