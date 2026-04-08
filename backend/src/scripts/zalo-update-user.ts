/**
 * zalo-update-user.ts — Update a Zalo user's info by phone number.
 *
 * Looks up the user_id from phone, then calls the update API.
 *
 * Run:
 *   cd backend && npx tsx src/scripts/zalo-update-user.ts [phone] [--notes "some note"]
 *
 * Examples:
 *   npx tsx src/scripts/zalo-update-user.ts 84900000000 --notes "Benh nhan tiem phong"
 *   npx tsx src/scripts/zalo-update-user.ts 0900000000
 */

import { lookupByPhone } from "../shared/zalo/contacts";
import { callOaApi } from "../shared/zalo/client";
import { assertZaloSuccess } from "../shared/zalo/errors";
import { normalizePhoneForZalo } from "../shared/zalo/send";
import { getPool } from "../db/client";

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  const phoneArg = args.find((a) => !a.startsWith("--")) ?? "84900000000";
  const notesIdx = args.indexOf("--notes");
  const notes = notesIdx !== -1 ? args[notesIdx + 1] : "Test note from clinic backend";

  const normalized = normalizePhoneForZalo(phoneArg);
  console.log(`\n── Zalo Update User`);
  console.log(`  Phone input:  ${phoneArg}`);
  console.log(`  Normalized:   ${normalized}`);
  console.log(`  Notes:        ${notes}`);

  // 1. Look up user_id by phone
  console.log(`\n── Looking up user_id...`);
  const userId = await lookupByPhone(normalized);

  if (!userId) {
    console.log(`  ✗ User not found — phone not following the OA.`);
    await getPool().end();
    return;
  }

  console.log(`  ✓ user_id: ${userId}`);

  // 2. Call update API
  console.log(`\n── Calling user update API...`);
  const data = await callOaApi("/v3.0/oa/user/update", {
    method: "POST",
    body: {
      user_id: userId,
      user_alias: notes,
    },
  });

  assertZaloSuccess(data, `updateUser(${userId})`, "oa");

  console.log(`  ✓ Update success: ${JSON.stringify(data)}`);
  console.log(`\n── Done.\n`);
  await getPool().end();
}

run().catch((err) => {
  console.error("Fatal:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
