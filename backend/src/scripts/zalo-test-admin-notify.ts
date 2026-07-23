/**
 * zalo-test-admin-notify.ts — Smoke-test the admin notify path end-to-end.
 *
 * Two scenarios:
 *   --scenario=short (default)  one ASCII test message to a single admin
 *   --scenario=long             a realistic schedule notice with absurdly
 *                                long symptoms + extra notes, dispatched
 *                                through notifyAdminsOfNewSchedule. Use this
 *                                to verify the multi-message split on a phone.
 *
 * Run (dev, from repo root):
 *   cd backend && npx tsx src/scripts/zalo-test-admin-notify.ts
 *   cd backend && npx tsx src/scripts/zalo-test-admin-notify.ts --scenario=long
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
import {
  allAdmins,
  notifyAdminsOfNewSchedule,
  type AdminScheduleNotice,
} from "../shared/zalo/admin-notify";
import { sendText } from "../shared/zalo/send";

const DEFAULT_ADMIN_NAME = "Admin (dev)";

interface Args {
  uid?:      string;
  name?:     string;
  scenario:  "short" | "long";
}

function parseArgs(): Args {
  const out: Args = { scenario: "short" };
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith("--uid=")) out.uid = arg.slice("--uid=".length);
    else if (arg.startsWith("--name=")) out.name = arg.slice("--name=".length);
    else if (arg.startsWith("--scenario=")) {
      const v = arg.slice("--scenario=".length);
      if (v === "short" || v === "long") out.scenario = v;
      else { console.error(`Unknown --scenario=${v}; use short|long`); process.exit(1); }
    }
  }
  return out;
}

function pickAdmin(args: Args): { uid: string; name: string } {
  const admins = allAdmins();
  if (args.uid) {
    const match = admins.find((a) => a.uid === args.uid);
    if (!match) { console.error(`UID ${args.uid} is not in the ZALO_ADMIN_ALLOWLIST. Refusing to send.`); process.exit(1); }
    return { uid: match.uid, name: match.name };
  }
  const targetName = args.name ?? DEFAULT_ADMIN_NAME;
  const match = admins.find((a) => a.name === targetName);
  if (!match) {
    console.error(`No admin named "${targetName}" in ZALO_ADMIN_ALLOWLIST. Available:`);
    for (const a of admins) console.error(`  - ${a.name} (uid=${a.uid})`);
    process.exit(1);
  }
  return { uid: match.uid, name: match.name };
}

async function runShort(args: Args): Promise<void> {
  const { uid, name } = pickAdmin(args);
  const stamp = new Date().toISOString();
  const text =
    `[TEST] Admin notify smoke test\n` +
    `Recipient: ${name}\n` +
    `UID: ${uid}\n` +
    `Sent at: ${stamp}\n` +
    `\n` +
    `Neu ban nhan duoc tin nay, tinh nang thong bao lich hen moi da hoat dong.`;

  console.log(`── [short] Sending test chat to ${name} (uid=${uid})...`);
  const messageId = await sendText(uid, text);
  console.log(`✓ Sent. zalo message_id=${messageId}`);
}

/**
 * Dispatch a fake booking notice through the real notifyAdminsOfNewSchedule
 * path. Sends to every receivesNotifications=true admin (Dung by default).
 *
 * The fake notice is large on purpose so the message splitter triggers — you
 * should see 3 separate chat bubbles arrive in order:
 *   1. "Khách hẹn: ..."
 *   2. "Bệnh: <very long Vietnamese paragraph, truncated if > 1800 chars>"
 *   3. "note: Mang theo BHYT, ..."
 */
async function runLong(): Promise<void> {
  const longSymptoms =
    "Đau lưng kinh niên hơn 3 tháng, đau lan xuống chân phải, " +
    "tê các ngón chân và mất cảm giác khi đi bộ đường dài. ".repeat(40);
  const note =
    "Mang theo BHYT, giấy chuyển viện và toa thuốc cũ. " +
    "Bệnh nhân đi cùng người nhà để hỗ trợ di chuyển. ".repeat(30);

  const notice: AdminScheduleNotice = {
    customer_name:   "Bệnh nhân TEST",
    phone:           "0900000000",
    scheduled_at:    new Date(),
    symptoms:        longSymptoms,
    additional_help: note,
    confirmation_id: 9999,
  };

  console.log(`── [long] Dispatching synthetic booking via notifyAdminsOfNewSchedule()`);
  console.log(`   symptoms length: ${longSymptoms.length} chars`);
  console.log(`   note length:     ${note.length} chars`);
  console.log(`── Watch your Zalo: messages should arrive as separate chat bubbles.`);
  await notifyAdminsOfNewSchedule(notice);
  console.log(`✓ Dispatch returned. See per-admin info/error log lines above for delivery results.`);
}

async function run(): Promise<void> {
  const args = parseArgs();

  try {
    if (args.scenario === "long") {
      await runLong();
    } else {
      await runShort(args);
    }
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
