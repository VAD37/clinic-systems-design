/**
 * zalo-lookup.ts — Look up a Zalo user UUID by phone number.
 *
 * Checks if the phone is following the OA. If found, can optionally
 * send a test message.
 *
 * Run:
 *   cd backend && npx tsx src/scripts/zalo-lookup.ts [phone] [--send]
 *
 * Examples:
 *   npx tsx src/scripts/zalo-lookup.ts 0900000000
 *   npx tsx src/scripts/zalo-lookup.ts 0900000000 --send
 */

import { lookupByPhone } from "../shared/zalo/contacts";
import { sendText, normalizePhoneForZalo } from "../shared/zalo/send";
import { query } from "../db/client";
import { getPool } from "../db/client";

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  const phoneArg = args.find((a) => !a.startsWith("--")) ?? "0900000000";
  const shouldSend = args.includes("--send");

  const normalized = normalizePhoneForZalo(phoneArg);
  console.log(`\n── Zalo UUID Lookup`);
  console.log(`  Phone input:    ${phoneArg}`);
  console.log(`  Normalized:     ${normalized}`);

  // Look up UUID
  console.log(`\n── Calling lookupByPhone("${normalized}")...`);
  const uuid = await lookupByPhone(normalized);

  if (!uuid) {
    console.log(`  ✗ User not found — phone not following the OA.`);
    console.log(`  → Must use ZBS template (paid) to reach this user.`);
    await getPool().end();
    return;
  }

  console.log(`  ✓ UUID found: ${uuid}`);

  // Check if linked to a client
  const linked = await query<{ id: string; full_name: string }>(
    `SELECT c.id, c.full_name FROM clients c
     JOIN zalo_contacts zc ON c.zalo_contact_id = zc.id
     WHERE zc.zalo_id = $1 LIMIT 1`,
    [uuid],
  );

  if (linked.rows[0]) {
    console.log(`  ✓ Linked to client: ${linked.rows[0].full_name} (id=${linked.rows[0].id})`);
  } else {
    console.log(`  ○ Not linked to any client yet.`);
    console.log(`    To link: call linkToClient(clientId, "${uuid}")`);
  }

  // Check zalo_contacts cache
  const contact = await query<{ display_name: string; synced_at: string }>(
    `SELECT display_name, synced_at FROM zalo_contacts WHERE zalo_id = $1`,
    [uuid],
  );
  if (contact.rows[0]) {
    console.log(`  Display name: ${contact.rows[0].display_name ?? "(none)"}`);
    console.log(`  Last synced:  ${contact.rows[0].synced_at}`);
  }

  // Optional test send
  if (shouldSend) {
    console.log(`\n── Sending test message...`);
    try {
      const msgId = await sendText(uuid, "[Test] Xin chào từ clinic backend");
      console.log(`  ✓ Message sent, msg_id=${msgId}`);
    } catch (err) {
      console.error(`  ✗ Send failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`\n── Done.\n`);
  await getPool().end();
}

run().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
