/**
 * zalo-test-admin-notify.ts — Smoke-test the admin notify path end-to-end.
 *
 * Sends a clearly-marked test chat message to a single admin UID via
 * the same code path that POST /api/v1/appointments uses.
 *
 * Defaults to "Admin (dev)" — the dev account in the allowlist.
 *
 * Run (dev, from repo root):
 *   cd backend && npx tsx src/scripts/zalo-test-admin-notify.ts
 *
 * Run (against a specific admin):
 *   cd backend && npx tsx src/scripts/zalo-test-admin-notify.ts --name="Clinic Admin"
 *   cd backend && npx tsx src/scripts/zalo-test-admin-notify.ts --uid=0000000000000000000
 *
 * Run (prod container, compiled JS — no tsx available):
 *   docker exec clinic_backend_scheduler node /app/dist/scripts/zalo-test-admin-notify.js
 *
 * Exits non-zero if the send call throws.
 */

import { getPool } from "../db/client";
import { ZALO_ADMINS } from "../shared/zalo/admin-notify";
import { sendText } from "../shared/zalo/send";

const DEFAULT_ADMIN_NAME = "Admin (dev)";

function parseArgs(): { uid?: string; name?: string } {
  const out: { uid?: string; name?: string } = {};
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--uid=")) out.uid = arg.slice("--uid=".length);
    else if (arg.startsWith("--name=")) out.name = arg.slice("--name=".length);
  }
  return out;
}

async function run(): Promise<void> {
  const args = parseArgs();

  let uid:  string;
  let name: string;

  if (args.uid) {
    const match = ZALO_ADMINS.find((a) => a.uid === args.uid);
    if (!match) {
      console.error(`UID ${args.uid} is not in the ZALO_ADMINS allowlist. Refusing to send.`);
      process.exit(1);
    }
    uid  = match.uid;
    name = match.name;
  } else {
    const targetName = args.name ?? DEFAULT_ADMIN_NAME;
    const match = ZALO_ADMINS.find((a) => a.name === targetName);
    if (!match) {
      console.error(`No admin named "${targetName}" in ZALO_ADMINS. Available:`);
      for (const a of ZALO_ADMINS) console.error(`  - ${a.name} (uid=${a.uid})`);
      process.exit(1);
    }
    uid  = match.uid;
    name = match.name;
  }

  const stamp = new Date().toISOString();
  const text =
    `[TEST] Admin notify smoke test\n` +
    `Recipient: ${name}\n` +
    `UID: ${uid}\n` +
    `Sent at: ${stamp}\n` +
    `\n` +
    `Neu ban nhan duoc tin nay, tinh nang thong bao lich hen moi da hoat dong.`;

  console.log(`── Sending test chat to ${name} (uid=${uid})...`);
  try {
    const messageId = await sendText(uid, text);
    console.log(`✓ Sent. zalo message_id=${messageId}`);
  } catch (err) {
    console.error(`✗ Send failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  } finally {
    await getPool().end();
  }
}

run().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
