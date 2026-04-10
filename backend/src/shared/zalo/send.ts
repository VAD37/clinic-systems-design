/**
 * shared/zalo/send.ts — Outbound Zalo message delivery.
 *
 * Three delivery modes:
 *   sendText()            — patient has a linked zalo_contact_id (OA API, free)
 *   sendTemplateByUid()   — OA API v3 template via zalo user_id (paid, preferred when UID known)
 *   sendTemplate()        — ZBS fallback via phone number (paid per message)
 *
 * Two API bases:
 *   OA API:  openapi.zalo.me      (sendText, sendTemplateByUid, contacts)
 *   ZBS API: business.openapi.zalo.me (sendTemplate, template management)
 *
 * Every outbound message is logged to zalo_messages before returning.
 * Callers decide whether to retry on ZaloApiError.
 *
 * Never import from services/ — this is a shared library.
 */

import { query }  from "../../db/client";
import { logger } from "../logger";
import { callOaApi, callZbsApi } from "./client";
import { ZaloApiError, assertZaloSuccess } from "./errors";

const SVC = "zalo:send";

// Re-export for backward compatibility — callers that catch these still work
export { ZaloApiError } from "./errors";
// Re-export client helpers so existing callers that import callZaloApi from here still compile
export { callOaApi as callZaloApi, callZbsApi } from "./client";

// ── Phone normalization ─────────────────────────────────────────────────────

/**
 * Normalize a Vietnamese phone number to Zalo's required format: "84XXXXXXXXX" (no +).
 *
 * Handles:
 *   "0900000000"    → "84900000000"
 *   "+84900000000"  → "84900000000"
 *   "840900000000"  → "84900000000"
 *   "84900000000"   → "84900000000"
 *   "036 391 3097"  → "84900000000"
 */
export function normalizePhoneForZalo(phone: string): string {
  // Strip whitespace, dashes, dots
  let cleaned = phone.replace(/[\s\-\.\(\)]/g, "");

  if (cleaned.length < 9) {
    throw new Error(`Phone number too short: "${phone}"`);
  }

  // Strip leading +
  if (cleaned.startsWith("+")) {
    cleaned = cleaned.slice(1);
  }

  // "840XXXXXXXX" → "84XXXXXXXXX" (extra 0 after country code)
  if (cleaned.startsWith("840") && cleaned.length === 12) {
    cleaned = "84" + cleaned.slice(3);
  }

  // "0XXXXXXXXX" → "84XXXXXXXXX"
  if (cleaned.startsWith("0")) {
    cleaned = "84" + cleaned.slice(1);
  }

  // Should now be "84XXXXXXXXX" (11 digits)
  if (!cleaned.startsWith("84") || cleaned.length < 11 || cleaned.length > 12) {
    throw new Error(`Cannot normalize phone "${phone}" to Zalo format (got "${cleaned}")`);
  }

  return cleaned;
}

// ── Internal helpers ──────────────────────────────────────────────────────────

async function logMessage(
  zaloId:    string,
  content:   string,
  rawData:   unknown,
): Promise<void> {
  await query(
    `INSERT INTO zalo_messages (zalo_id, direction, message_type, content, raw_data, sent_at)
     VALUES ($1, 'out', 'text', $2, $3, NOW())`,
    [zaloId || null, content, JSON.stringify(rawData)],
  );
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Send a plain text message to a Zalo user via OA (customer service window).
 * Only works within 48h of the user's last interaction with the OA.
 * @param zaloUserId  — Zalo user_id string (from zalo_contacts.zalo_id)
 * @param text        — message body
 * @returns           — Zalo message_id
 */
export async function sendText(zaloUserId: string, text: string): Promise<string> {
  const data = await callOaApi("/v3.0/oa/message/cs", { body: {
    recipient: { user_id: zaloUserId },
    message:   { text },
  } });

  assertZaloSuccess(data, `sendText to ${zaloUserId}`, "oa");

  const messageId = data.data?.message_id as string ?? "";
  await logMessage(messageId, text, data);
  logger.info(SVC, `Text sent to ${zaloUserId} msg_id=${messageId}`);
  return messageId;
}

/**
 * Send a ZBS template message via phone number (SĐT path).
 * For patients without OA connection. Paid per message.
 * @param phone       — Vietnamese phone number (any format, normalized internally)
 * @param templateId  — Zalo ZBS template ID
 * @param params      — template parameter key/value pairs
 * @returns           — Zalo message_id
 */
export async function sendTemplate(
  phone:      string,
  templateId: string,
  params:     Record<string, unknown>,
): Promise<string> {
  const normalizedPhone = normalizePhoneForZalo(phone);

  const data = await callZbsApi("/message/template", { body: {
    phone:         normalizedPhone,
    template_id:   templateId,
    template_data: params,
    tracking_id:   `clinic_${Date.now()}`,
  } });

  assertZaloSuccess(data, `sendTemplate to ${normalizedPhone}`, "zbs");

  const messageId = data.data?.message_id as string ?? "";
  await logMessage(messageId, `[ZBS template ${templateId}]`, data);
  logger.info(SVC, `Template sent to ${normalizedPhone} template=${templateId} msg_id=${messageId}`);
  return messageId;
}

/**
 * Send a ZBS template message via Zalo user ID (OA API v3).
 * Preferred over sendTemplate() when the patient follows the OA — no phone normalization needed.
 * @param zaloUserId  — OA-scoped Zalo user_id (from zalo_contacts.zalo_id)
 * @param templateId  — Zalo ZBS template ID
 * @param params      — template parameter key/value pairs
 * @returns           — Zalo message_id
 */
export async function sendTemplateByUid(
  zaloUserId: string,
  templateId: string,
  params:     Record<string, unknown>,
): Promise<string> {
  const data = await callOaApi("/v3.0/oa/message/template", { body: {
    user_id:       zaloUserId,
    template_id:   templateId,
    template_data: params,
  } });

  assertZaloSuccess(data, `sendTemplateByUid to ${zaloUserId}`, "oa");

  const messageId = data.data?.message_id as string ?? "";
  await logMessage(messageId, `[OA template ${templateId}]`, data);
  logger.info(SVC, `Template sent to uid=${zaloUserId} template=${templateId} msg_id=${messageId}`);
  return messageId;
}
