/**
 * notifications.ts — Single read of the `notifications_enabled` settings row.
 *
 * One master switch for every outbound Zalo message. Each workflow handler
 * (handle-prescription-delivery, handle-return-reminder, handle-post-checkup)
 * calls this before sending. Off → mark event skipped, no message goes out.
 *
 * Default-to-false on missing row or DB error — patient messages should never
 * leak out due to a misconfigured or unreachable settings table.
 */

import { query } from "../../db/client";
import { logger } from "../logger";

const SVC = "notifications";

export async function isNotificationsEnabled(): Promise<boolean> {
  try {
    const res = await query<{ enabled: boolean }>(
      "SELECT enabled FROM settings WHERE key_name = 'notifications_enabled'",
    );
    const row = res.rows[0];
    if (!row) return false;
    return row.enabled === true;
  } catch (err) {
    logger.warn(SVC, "could not read notifications_enabled — defaulting to false", { err: String(err) });
    return false;
  }
}
