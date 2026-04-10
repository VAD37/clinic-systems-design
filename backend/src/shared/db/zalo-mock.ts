/**
 * shared/db/zalo-mock.ts — Zalo mock-mode flag reader.
 *
 * When `zalo_mock_enabled = true` in the settings table, all Zalo sends
 * (both OA text and ZBS template) are redirected to the hardcoded test account
 * instead of the real patient. Toggle via NocoDB — takes effect on next send.
 *
 * Test account:
 *   phone : 0900000000
 *   zaloId: 570713080226194464
 *
 * TODO: remove DEV_PHONE / DEV_UID and this file before production launch.
 */

import { query } from "../../db/client";
import { logger } from "../logger";

// TODO: remove before production launch
export const MOCK_PHONE = "0900000000";
export const MOCK_UID   = "570713080226194464";

const SVC = "zalo:mock";

/**
 * Returns true when `zalo_mock_enabled` is set to true in the settings table.
 * Defaults to false when the row is missing (safe — never silently mocks in prod).
 */
export async function isZaloMockEnabled(): Promise<boolean> {
  try {
    const res = await query<{ enabled: boolean }>(
      "SELECT enabled FROM settings WHERE key_name = 'zalo_mock_enabled'",
      [],
    );
    const row = res.rows[0];
    if (!row) return false; // missing key → NOT mocked (fail-safe default)
    return row.enabled === true;
  } catch (err) {
    logger.warn(SVC, "Failed to read zalo_mock_enabled — defaulting to false", {
      error: String(err),
    });
    return false;
  }
}
