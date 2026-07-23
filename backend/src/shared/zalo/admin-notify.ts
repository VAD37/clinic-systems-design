/**
 * shared/zalo/admin-notify.ts — Notify OA admins about new schedules via free-text chat.
 *
 * Uses POST openapi.zalo.me/v3.0/oa/message/cs (sendText) — the message lands
 * as a normal chat bubble in the admin ↔ OA thread, not as a template card.
 *
 * Per Zalo docs (from 2026-01-01): unlimited free CS messages inside the 48h
 * window. Outside the window, the OA's monthly free quota applies (~9000/month
 * per OA plan in our case). We do not differentiate here — sendText() returns
 * success either way; failures (window expired, user blocked, etc.) come back
 * as ZaloApiError and are logged per-admin without blocking the others.
 *
 * Allowlist of recipient UIDs is hardcoded below. Changing it requires a
 * commit + redeploy — intentional, since this is a security-sensitive list
 * (we are sending raw patient contact info to these accounts).
 */

import { logger } from "../logger";
import { sendText } from "./send";

const SVC = "zalo:admin-notify";

// ── Admin allowlist ─────────────────────────────────────────────────────────
//
// OA-scoped Zalo user IDs (NOT the regular Zalo IDs). These are returned by
// the OA's user/getlist or webhook events for users following this OA.
// Shared OA ID across all entries: 1341741548753187671 (ph co xuong khop).
//
// Archive — keep entries here even when receivesNotifications=false, so we
// have a record of who has been authorized historically.

export interface ZaloAdmin {
  name:                  string;
  uid:                   string;
  oaId:                  string;
  receivesNotifications: boolean;
}

export const ZALO_ADMINS: readonly ZaloAdmin[] = [
  // Dev account — used for end-to-end smoke tests (npm run zalo:test-admin-notify).
  // Kept in the allowlist so the CLI can still target it explicitly via --name=,
  // but no longer receives production notifications.
  {
    name:                  "Admin (dev)",
    uid:                   "0000000000000000000",
    oaId:                  "1341741548753187671",
    receivesNotifications: false,
  },
  // BS Xuan — production OA admin for "ph co xuong khop" clinic
  {
    name:                  "Clinic Admin",
    uid:                   "0000000000000000001",
    oaId:                  "1341741548753187671",
    receivesNotifications: true,
  },
];

/** Subset of admins who should currently receive notifications. */
export function activeAdmins(): readonly ZaloAdmin[] {
  return ZALO_ADMINS.filter((a) => a.receivesNotifications);
}

// ── Notice payload ──────────────────────────────────────────────────────────

export interface AdminScheduleNotice {
  customer_name:   string;
  phone:           string | null;
  scheduled_at:    Date;
  symptoms:        string;
  additional_help: string | null;
  confirmation_id: number;
}

// ── Formatter (pure, exported for testing) ──────────────────────────────────

/** Format a Date as "DD/MM/YYYY HH:MM" in Vietnam timezone. */
function formatVnDateTime(d: Date): string {
  const vn = new Date(d.getTime() + 7 * 3600_000);
  const dd  = String(vn.getUTCDate()).padStart(2, "0");
  const mm  = String(vn.getUTCMonth() + 1).padStart(2, "0");
  const yy  = vn.getUTCFullYear();
  const hh  = String(vn.getUTCHours()).padStart(2, "0");
  const min = String(vn.getUTCMinutes()).padStart(2, "0");
  return `${dd}/${mm}/${yy} ${hh}:${min}`;
}

/**
 * Per-message hard ceiling. Zalo's documented limit is 2000 chars, but we leave
 * headroom for UTF-8 byte expansion (Vietnamese diacritics can push a char to
 * 3 bytes) and for the rare edge case where Zalo counts bytes not codepoints.
 */
const MAX_MESSAGE_LEN = 1800;

/**
 * If a single line on its own exceeds MAX_MESSAGE_LEN, truncate it to fit with
 * a trailing "..." marker. Used as a last resort — the booking flow caps name
 * at 200 and symptoms at 2000 upstream, so the overflow path mostly kicks in
 * for absurdly long symptoms only.
 */
function truncateLine(line: string): string {
  if (line.length <= MAX_MESSAGE_LEN) return line;
  return line.slice(0, MAX_MESSAGE_LEN - 3) + "...";
}

/**
 * Pack a list of label-lines into as few Zalo messages as possible. The first
 * line (header) is always sent. Subsequent lines (Bệnh, note) are appended to
 * the current message if they fit, otherwise they start a new message.
 *
 * Returns an array of strings, each ≤ MAX_MESSAGE_LEN.
 */
function packMessages(lines: readonly string[]): string[] {
  const messages: string[] = [];
  let current = "";

  for (const raw of lines) {
    const line = truncateLine(raw);
    if (current === "") {
      current = line;
      continue;
    }
    const candidate = current + "\n" + line;
    if (candidate.length <= MAX_MESSAGE_LEN) {
      current = candidate;
    } else {
      messages.push(current);
      current = line;
    }
  }

  if (current !== "") messages.push(current);
  return messages;
}

/**
 * Build the messages to send for a new-schedule notice.
 *
 * Layout (single message when everything fits):
 *   Khách hẹn: <name> - <phone>. <DD/MM/YYYY HH:MM>.
 *   Bệnh: <symptoms>
 *   note: <additional_help>
 *
 * When the body doesn't fit in one message, the Bệnh and/or note lines split
 * into their own follow-up message. Symptoms longer than MAX_MESSAGE_LEN are
 * truncated with "..." so they always fit in a single message.
 */
export function formatScheduleMessages(notice: AdminScheduleNotice): string[] {
  // Strip whitespace so Zalo renders the phone as a tappable tel: link.
  // Any internal spaces ("0900 000 000") break the auto-link detection.
  const stripped = notice.phone?.replace(/\s+/g, "") ?? "";
  const dateStr  = formatVnDateTime(notice.scheduled_at);
  const header   = stripped !== ""
    ? `Khách hẹn: ${notice.customer_name} - ${stripped}. ${dateStr}.`
    : `Khách hẹn: ${notice.customer_name}. ${dateStr}.`;
  const lines: string[] = [header];
  if (notice.symptoms.trim() !== "") {
    lines.push(`Bệnh: ${notice.symptoms.trim()}`);
  }
  if (notice.additional_help && notice.additional_help.trim() !== "") {
    lines.push(`note: ${notice.additional_help.trim()}`);
  }
  return packMessages(lines);
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Fan-out new-schedule chat messages to every admin in the active allowlist.
 * Messages within an admin go out sequentially (to preserve order in the chat
 * thread); admins are notified in parallel.
 *
 * Internal failures are caught per-recipient and logged — never thrown.
 * Safe to call as fire-and-forget; the returned promise always resolves.
 */
export async function notifyAdminsOfNewSchedule(notice: AdminScheduleNotice): Promise<void> {
  // No phone → admins can't call back. Skip the notification entirely rather
  // than spam them with an unactionable message.
  const phoneStripped = notice.phone?.replace(/\s+/g, "") ?? "";
  if (phoneStripped === "") {
    logger.info(SVC, "Schedule has no phone — skipping admin notification", {
      confirmation_id: notice.confirmation_id,
    });
    return;
  }

  const recipients = activeAdmins();
  if (recipients.length === 0) {
    logger.info(SVC, "No active admins configured — skipping");
    return;
  }

  const messages = formatScheduleMessages(notice);

  await Promise.all(recipients.map(async (admin) => {
    for (let i = 0; i < messages.length; i++) {
      const text = messages[i]!;
      try {
        const messageId = await sendText(admin.uid, text);
        logger.info(SVC, `Notified ${admin.name} (${i + 1}/${messages.length})`, {
          uid:             admin.uid,
          confirmation_id: notice.confirmation_id,
          message_id:      messageId,
        });
      } catch (err) {
        logger.error(SVC, `Failed to notify ${admin.name} (${i + 1}/${messages.length})`, {
          uid:             admin.uid,
          confirmation_id: notice.confirmation_id,
          message:         err instanceof Error ? err.message : String(err),
        });
        // continue to the next message — partial delivery is better than silence
      }
    }
  }));
}
