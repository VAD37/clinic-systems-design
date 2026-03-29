/**
 * shared/zalo/send.ts — Outbound Zalo message delivery.
 *
 * Two delivery modes:
 *   sendText()     — patient has a linked zalo_contact_id (preferred)
 *   sendTemplate() — ZBS fallback for patients without OA connection
 *
 * Every outbound message is logged to zalo_messages before returning.
 * Callers decide whether to retry on ZaloDeliveryError.
 *
 * Never import from services/ — this is a shared library.
 */

import { config } from "../config";
import { query }  from "../../db/client";
import { logger } from "../logger";

const SVC = "zalo:send";

// ── Error types ───────────────────────────────────────────────────────────────

export class ZaloRateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZaloRateLimitError";
  }
}

export class ZaloDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZaloDeliveryError";
  }
}

// ── Internal helpers ──────────────────────────────────────────────────────────

interface ZaloApiResponse {
  error:   number;
  message: string;
  data?:   { message_id?: string };
}

async function callZaloApi(path: string, body: unknown): Promise<ZaloApiResponse> {
  const res = await fetch(`${config.zalo.apiBase}${path}`, {
    method:  "POST",
    headers: {
      "access_token": config.zalo.accessToken(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  let data: ZaloApiResponse;
  try {
    data = JSON.parse(text) as ZaloApiResponse;
  } catch {
    throw new ZaloDeliveryError(`Non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }

  if (res.status === 429) throw new ZaloRateLimitError(`Rate limited: ${data.message}`);
  return data;
}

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
 * Send a plain text message to a Zalo user via OA.
 * @param zaloUserId  — Zalo user_id string (from zalo_contacts.zalo_id)
 * @param text        — message body
 * @returns           — Zalo message_id
 */
export async function sendText(zaloUserId: string, text: string): Promise<string> {
  const data = await callZaloApi("/v3/oa/message/cs", {
    recipient: { user_id: zaloUserId },
    message:   { text },
  });

  if (data.error !== 0) throw new ZaloDeliveryError(`Zalo error ${data.error}: ${data.message}`);

  const messageId = data.data?.message_id ?? "";
  await logMessage(messageId, text, data);
  logger.info(SVC, `Text sent to ${zaloUserId} msg_id=${messageId}`);
  return messageId;
}

/**
 * Send a ZBS template message (fallback for users without OA connection).
 * @param phone       — E.164 phone number e.g. "+84900000000"
 * @param templateId  — Zalo ZBS template ID
 * @param params      — template parameter key/value pairs
 * @returns           — Zalo message_id
 */
export async function sendTemplate(
  phone:      string,
  templateId: string,
  params:     Record<string, string>,
): Promise<string> {
  const data = await callZaloApi("/v2/oa/template/message/sendmessage", {
    phone,
    template_id:   templateId,
    template_data: { params },
    tracking_id:   `clinic_${Date.now()}`,
  });

  if (data.error !== 0) throw new ZaloDeliveryError(`ZBS error ${data.error}: ${data.message}`);

  const messageId = data.data?.message_id ?? "";
  await logMessage(messageId, `[ZBS template ${templateId}]`, data);
  logger.info(SVC, `Template sent to ${phone} template=${templateId} msg_id=${messageId}`);
  return messageId;
}
