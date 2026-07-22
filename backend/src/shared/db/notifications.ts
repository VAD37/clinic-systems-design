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

/** Tri-state read of the notifications master switch (drain-time gate, RISK-4). */
export type NotificationsState = "on" | "off" | "unknown";

/**
 * Tri-state read of `notifications_enabled` for the delivery worker's drain-time gate
 * (RISK-4). Unlike isNotificationsEnabled — which collapses a DB error to false so a
 * producer never leaks a message — the drain-time gate MUST distinguish a genuine OFF
 * from a transient read failure:
 *   - a genuine OFF terminally suppresses a queued workflow_event (drop the backlog row);
 *   - a transient settings-read failure must only DEFER (retry next tick), never
 *     terminally drop a whole reminder backlog on a momentary DB blip.
 *
 * Mapping: row.enabled === true → "on"; row present but not true → "off"; missing row →
 * "off"; the query threw (DB error) → "unknown". This function is ADDITIVE — callers
 * that need the safe-default boolean keep using isNotificationsEnabled unchanged.
 */
export async function readNotificationsState(): Promise<NotificationsState> {
  try {
    const res = await query<{ enabled: boolean }>(
      "SELECT enabled FROM settings WHERE key_name = 'notifications_enabled'",
    );
    const row = res.rows[0];
    if (!row) return "off";
    return row.enabled === true ? "on" : "off";
  } catch (err) {
    logger.warn(SVC, "could not read notifications_enabled — deferring (state unknown)", { err: String(err) });
    return "unknown";
  }
}
