/**
 * shared/zalo/contacts.ts — Look up and link Zalo users to clinic clients.
 *
 * Usage flow:
 *   1. lookupByPhone(phone) — check DB cache first, then Zalo OA API on miss
 *   2. linkToClient(clientId, zaloUserId) — update clients.zalo_contact_id
 *
 * Never import from services/ — this is a shared library.
 */

import { config } from "../config";
import { query }  from "../../db/client";
import { logger } from "../logger";

const SVC = "zalo:contacts";

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Look up a Zalo user_id by phone number.
 * Checks zalo_contacts table first (cache hit). Falls back to Zalo OA API.
 * Returns null if not found or if the user has not interacted with the OA.
 */
export async function lookupByPhone(phone: string): Promise<string | null> {
  // 1. Cache check
  const cached = await query<{ zalo_id: string }>(
    "SELECT zalo_id FROM zalo_contacts WHERE phone = $1 AND zalo_id IS NOT NULL LIMIT 1",
    [phone],
  );
  if (cached.rows[0]?.zalo_id) {
    logger.info(SVC, `Cache hit: ${phone} → ${cached.rows[0].zalo_id}`);
    return cached.rows[0].zalo_id;
  }

  // 2. Zalo OA API lookup
  try {
    const res = await fetch(
      `${config.zalo.apiBase}/v3/oa/user/getlist?data=${encodeURIComponent(JSON.stringify({ phone }))}`,
      {
        headers: { "access_token": config.zalo.accessToken() },
      },
    );
    const data = await res.json() as {
      error:   number;
      message: string;
      data?:   { users?: { user_id?: string; display_name?: string; avatar?: string }[] };
    };

    if (data.error !== 0 || !data.data?.users?.length) {
      logger.info(SVC, `Phone ${phone} not found in Zalo OA: ${data.message}`);
      return null;
    }

    const user = data.data.users[0];
    if (!user.user_id) return null;

    // Upsert into zalo_contacts cache
    await query(
      `INSERT INTO zalo_contacts (zalo_id, phone, display_name, avatar_url, raw_data, synced_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (zalo_id) DO UPDATE SET
         phone        = EXCLUDED.phone,
         display_name = EXCLUDED.display_name,
         avatar_url   = EXCLUDED.avatar_url,
         raw_data     = EXCLUDED.raw_data,
         synced_at    = NOW()`,
      [user.user_id, phone, user.display_name ?? null, user.avatar ?? null, JSON.stringify(data.data)],
    );

    logger.info(SVC, `API lookup: ${phone} → ${user.user_id}`);
    return user.user_id;
  } catch (err) {
    logger.warn(SVC, `Zalo lookup failed for ${phone}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * Link a Zalo user to a clinic client record.
 * Updates clients.zalo_contact_id to the zalo_contacts row's primary key.
 */
export async function linkToClient(clientId: string, zaloUserId: string): Promise<void> {
  // Ensure zalo_contacts row exists
  await query(
    `INSERT INTO zalo_contacts (zalo_id, synced_at)
     VALUES ($1, NOW())
     ON CONFLICT (zalo_id) DO NOTHING`,
    [zaloUserId],
  );

  // Get the row id
  const res = await query<{ id: number }>(
    "SELECT id FROM zalo_contacts WHERE zalo_id = $1",
    [zaloUserId],
  );
  const contactId = res.rows[0]?.id;
  if (!contactId) return;

  await query(
    "UPDATE clients SET zalo_contact_id = $1, updated_at = NOW() WHERE id = $2",
    [contactId, clientId],
  );
  logger.info(SVC, `Linked client ${clientId} → zalo_contact ${contactId} (${zaloUserId})`);
}
