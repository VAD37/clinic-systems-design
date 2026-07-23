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

import { query, withTransaction } from "../../db/client";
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
 *   "090 000 0000"  → "84900000000"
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

// ── Sent-ledger dedup (System 4 hardening, RISK-3) ─────────────────────────────

/**
 * Idempotent — add the sent-ledger `dedup_key` column + its partial unique index to
 * zalo_messages if absent. Wired at each service entrypoint boot (index-scheduler /
 * index-api / index.ts) because `make prod-deploy` restarts containers WITHOUT
 * running db:init. The two DDL statements MUST stay byte-identical to the ALTER/CREATE
 * INDEX in db/schema.sql section 7b.
 *
 * B1 fix #3: the ALTER + CREATE INDEX run in ONE transaction, so a partial success can
 * never leave the column present but the arbiter index absent — the exact state that
 * makes logMessage's `ON CONFLICT (dedup_key)` insert fail 42P10 on every send. On
 * failure we log LOUDLY (dedup then degrades to the SELECT-based skip in logMessage / the
 * worker) and rethrow; the call site keeps it non-fatal so the worker stays available
 * (fixes #1/#2 prevent the duplicate-send storm regardless).
 */
export async function ensureZaloMessagesDedupKey(): Promise<void> {
  try {
    await withTransaction(async (c) => {
      await c.query(`ALTER TABLE zalo_messages ADD COLUMN IF NOT EXISTS dedup_key TEXT`);
      await c.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS zm_dedup_key_uidx ON zalo_messages (dedup_key) WHERE dedup_key IS NOT NULL`,
      );
    });
  } catch (err) {
    logger.error(
      SVC,
      "ensureZaloMessagesDedupKey failed — sent-ledger arbiter index absent; dedup degrades to SELECT-based skip",
      { err: err instanceof Error ? err.message : String(err) },
    );
    throw err;
  }
}

/**
 * Sent-ledger lookup: true iff an outbound zalo_messages row already carries this
 * stable dedup_key. The delivery worker calls this BEFORE sending so a re-drive of a
 * message a prior attempt already delivered + logged (but crashed before marking the
 * outbox row 'sent') performs NO second Zalo send.
 */
export async function hasZaloMessageWithDedupKey(dedupKey: string): Promise<boolean> {
  const res = await query<{ one: number }>(
    `SELECT 1 AS one FROM zalo_messages WHERE dedup_key = $1 LIMIT 1`,
    [dedupKey],
  );
  return res.rows.length > 0;
}

// ── Internal helpers ──────────────────────────────────────────────────────────

/** Base sent-ledger INSERT (no conflict clause). The ON CONFLICT arbiter is appended
 *  only on the normal path; the 42P10 fallback re-runs this base form verbatim. */
const ZM_INSERT_SQL =
  `INSERT INTO zalo_messages (zalo_id, direction, message_type, content, raw_data, dedup_key, sent_at)
     VALUES ($1, 'out', 'text', $2, $3, $4, NOW())`;

/**
 * True iff `err` is Postgres SQLSTATE 42P10 — "there is no unique or exclusion constraint
 * matching the ON CONFLICT specification". Raised by logMessage's insert when the arbiter
 * index `zm_dedup_key_uidx` is absent (a lock blip, or permanently when pre-existing
 * duplicate dedup_key rows blocked its creation). The shared db/client.query() wrapper
 * preserves the pg `.code`, so we branch on it directly (no fragile message parsing).
 */
function isNoConflictArbiterError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "42P10";
}

/**
 * Log one outbound message to zalo_messages. When `dedupKey` is provided (outbox-driven
 * sends), it is stamped into the sent-ledger and the INSERT is `ON CONFLICT (dedup_key)
 * DO NOTHING` so even a racing double-send cannot double-insert / double-count. Inbound
 * and non-outbox callers pass no dedupKey → dedup_key stays NULL (never in the partial
 * unique index, so the ON CONFLICT clause can never fire for them).
 *
 * B1 fix #2: if the arbiter index is absent the ON CONFLICT insert fails 42P10. Rather
 * than throw (which, pre-fix, re-drove the row → duplicate patient spam), we degrade:
 * record the row with a plain INSERT so the send is still ledgered (the SELECT-based
 * hasZaloMessageWithDedupKey skip-before-send then blocks a resend). ONLY 42P10 falls
 * back; every other error is rethrown for the caller (recordSent / fix #1) to handle.
 *
 * Exported for direct unit testing of the degradation path; not part of the public send API.
 */
export async function logMessage(
  zaloId:    string,
  content:   string,
  rawData:   unknown,
  dedupKey:  string | null = null,
): Promise<void> {
  const params = [zaloId || null, content, JSON.stringify(rawData), dedupKey];
  try {
    await query(`${ZM_INSERT_SQL}
     ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING`, params);
  } catch (err) {
    if (!isNoConflictArbiterError(err)) throw err;
    logger.warn(SVC, "sent-ledger arbiter index absent (42P10) — recording without ON CONFLICT dedup", { dedupKey });
    await query(ZM_INSERT_SQL, params);
  }
}

/**
 * Record a delivered message in the sent-ledger, swallowing any logging failure.
 *
 * B1 fix #1 (PRIMARY): callers invoke this ONLY after assertZaloSuccess has passed — i.e.
 * Zalo has ALREADY accepted the message. A post-send ledger-write failure must therefore
 * NEVER propagate: if it did, the outbox worker's decideOutcome would classify the throw
 * retryable and re-send a message the patient already received (duplicate spam), and every
 * send would also break message logging. We log loudly and treat the delivery as sent.
 * Only the post-send logging is swallowed here — the actual Zalo send error path
 * (assertZaloSuccess, upstream) is left untouched.
 */
async function recordSent(
  zaloId:   string,
  content:  string,
  rawData:  unknown,
  dedupKey: string | null,
): Promise<void> {
  try {
    await logMessage(zaloId, content, rawData, dedupKey);
  } catch (err) {
    logger.warn(SVC, "post-send message log failed — delivery already succeeded, keeping outcome=sent", {
      dedupKey,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Send a plain text message to a Zalo user via OA (customer service window).
 * Only works within 48h of the user's last interaction with the OA.
 * @param zaloUserId  — Zalo user_id string (from zalo_contacts.zalo_id)
 * @param text        — message body
 * @param dedupKey    — stable outbox dedup_key (optional). Recorded in the sent-ledger
 *                      for skip-before-send + ON CONFLICT dedup. The OA cs endpoint has
 *                      no idempotency/tracking field, so the local ledger is the guard
 *                      for this path (no unverified field is added to the request body).
 * @returns           — Zalo message_id
 */
export async function sendText(zaloUserId: string, text: string, dedupKey: string | null = null): Promise<string> {
  const data = await callOaApi("/v3.0/oa/message/cs", { body: {
    recipient: { user_id: zaloUserId },
    message:   { text },
  } });

  assertZaloSuccess(data, `sendText to ${zaloUserId}`, "oa");

  const messageId = data.data?.message_id as string ?? "";
  await recordSent(messageId, text, data, dedupKey);
  logger.info(SVC, `Text sent to ${zaloUserId} msg_id=${messageId}`);
  return messageId;
}

/**
 * Send a ZBS template message via phone number (SĐT path).
 * For patients without OA connection. Paid per message.
 * @param phone       — Vietnamese phone number (any format, normalized internally)
 * @param templateId  — Zalo ZBS template ID
 * @param params      — template parameter key/value pairs
 * @param dedupKey    — stable outbox dedup_key (optional). Passed to Zalo as the
 *                      `tracking_id` so a retry of the SAME logical message carries the
 *                      SAME token (CRIT-1). Zalo-side dedup on tracking_id is UNVERIFIED
 *                      — the guarantee stays at-least-once until a prod trial confirms
 *                      it; the local sent-ledger (dedupKey → logMessage) is the real
 *                      backstop. Non-outbox callers pass none → a per-send fallback id.
 * @returns           — Zalo message_id
 */
export async function sendTemplate(
  phone:      string,
  templateId: string,
  params:     Record<string, unknown>,
  dedupKey:   string | null = null,
): Promise<string> {
  const normalizedPhone = normalizePhoneForZalo(phone);

  const data = await callZbsApi("/message/template", { body: {
    phone:         normalizedPhone,
    template_id:   templateId,
    template_data: params,
    // Stable per-message idempotency token when driven by the outbox (dedupKey), else a
    // per-send fallback for ad-hoc/non-outbox callers. See dedupKey note above.
    tracking_id:   dedupKey ?? `clinic_${Date.now()}`,
  } });

  assertZaloSuccess(data, `sendTemplate to ${normalizedPhone}`, "zbs");

  const messageId = data.data?.message_id as string ?? "";
  await recordSent(messageId, `[ZBS template ${templateId}]`, data, dedupKey);
  logger.info(SVC, `Template sent to ${normalizedPhone} template=${templateId} msg_id=${messageId}`);
  return messageId;
}

/**
 * Send a ZBS template message via Zalo user ID (OA API v3).
 * Preferred over sendTemplate() when the patient follows the OA — no phone normalization needed.
 * @param zaloUserId  — OA-scoped Zalo user_id (from zalo_contacts.zalo_id)
 * @param templateId  — Zalo ZBS template ID
 * @param params      — template parameter key/value pairs
 * @param dedupKey    — stable outbox dedup_key (optional). Recorded in the sent-ledger
 *                      for skip-before-send + ON CONFLICT dedup. The OA v3 template
 *                      request body is left unchanged (no unverified tracking field);
 *                      the local ledger is the guard for this path.
 * @returns           — Zalo message_id
 */
export async function sendTemplateByUid(
  zaloUserId: string,
  templateId: string,
  params:     Record<string, unknown>,
  dedupKey:   string | null = null,
): Promise<string> {
  const data = await callOaApi("/v3.0/oa/message/template", { body: {
    user_id:       zaloUserId,
    template_id:   templateId,
    template_data: params,
  } });

  assertZaloSuccess(data, `sendTemplateByUid to ${zaloUserId}`, "oa");

  const messageId = data.data?.message_id as string ?? "";
  await recordSent(messageId, `[OA template ${templateId}]`, data, dedupKey);
  logger.info(SVC, `Template sent to uid=${zaloUserId} template=${templateId} msg_id=${messageId}`);
  return messageId;
}
