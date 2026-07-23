/**
 * zalo-send.ts — Manual test-send for registered ZBS templates.
 *
 * All active templates are defined in shared/zalo/templates.ts.
 * This script exercises them with CLI-supplied data.
 *
 * Run:
 *   cd backend && npx tsx src/scripts/zalo-send.ts --action=<action> [options]
 *
 * Actions:
 *   --action=exam-confirm   Send "Thông Báo Sau Khám" (template 611469)
 *   --action=post-checkup   Send "Chăm Sóc & Thăm Hỏi Sức Khỏe" (template 611468)
 *
 * Options:
 *   --phone=<number>          Recipient phone (required, any Vietnamese format)
 *   --zalo-id=<uid>           Recipient Zalo UID — if provided, sends via OA UID path (preferred)
 *   --customer-name=<name>    Patient display name (required)
 *   --id=<code>               Appointment / prescription code (required)
 *   --doctor-name=<name>      Doctor name (required)
 *   --next-date=<DD/MM/YYYY>  Next appointment date (required)
 *   --date=<DD/MM/YYYY>       Examination date (post-checkup only)
 *
 * Examples:
 *   # Send exam confirm via phone (ZBS path)
 *   npx tsx src/scripts/zalo-send.ts \
 *     --action=exam-confirm \
 *     --phone=0900000000 \
 *     --customer-name="Nguyễn Văn A" \
 *     --id=BN260225001 \
 *     --doctor-name="Bác sĩ Trần B" \
 *     --next-date="15/04/2026"
 *
 *   # Send post-checkup via UID (OA path, preferred)
 *   npx tsx src/scripts/zalo-send.ts \
 *     --action=post-checkup \
 *     --phone=0900000000 \
 *     --zalo-id=3485904339058348590 \
 *     --customer-name="Nguyễn Văn A" \
 *     --id=BN260225001 \
 *     --doctor-name="Bác sĩ Trần B" \
 *     --next-date="15/04/2026" \
 *     --date="10/04/2026"
 */

import { sendExamConfirm, sendPostCheckup, sendAppointmentReminder, sendScheduleConfirm } from "../shared/zalo/templates";
import type { ZaloRecipient } from "../shared/zalo/templates";

// ── CLI args ─────────────────────────────────────────────────────────────────

function getArg(name: string): string | undefined {
  const key = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(key));
  return found ? found.slice(key.length) : undefined;
}

function requireArg(name: string): string {
  const val = getArg(name);
  if (!val) {
    console.error(`✗ Missing required argument: --${name}`);
    process.exit(1);
  }
  return val;
}

/** Parse a DD/MM/YYYY CLI argument to a UTC Date (midnight VN = UTC-7h). */
function requireDateArg(name: string): Date {
  const raw = requireArg(name);
  const [dd, mm, yyyy] = raw.split("/").map(Number);
  if (!dd || !mm || !yyyy) {
    console.error(`✗ --${name} must be DD/MM/YYYY, got: ${raw}`);
    process.exit(1);
  }
  return new Date(Date.UTC(yyyy, mm - 1, dd, 0, 0, 0));
}

// ── Actions ──────────────────────────────────────────────────────────────────

async function actionExamConfirm(recipient: ZaloRecipient): Promise<void> {
  const params = {
    customer_name: requireArg("customer-name"),
    id:            requireArg("id"),
    doctor_name:   requireArg("doctor-name"),
    next_date:     requireDateArg("next-date"),
  };

  console.log("\n── Sending Thông Báo Sau Khám (611469)...");
  console.log(`  Recipient: ${recipient.zaloId ? `uid=${recipient.zaloId}` : `phone=${recipient.phone}`}`);
  console.log(`  Params:`, params);

  const msgId = await sendExamConfirm(recipient, params);
  const path = recipient.zaloId ? "OA UID" : "ZBS phone";
  console.log(`\n  ✓ Sent via ${path} — msg_id=${msgId}`);
}

async function actionPostCheckup(recipient: ZaloRecipient): Promise<void> {
  const params = {
    customer_name: requireArg("customer-name"),
    doctor_name:   requireArg("doctor-name"),
    next_date:     requireDateArg("next-date"),
    date:          requireDateArg("date"),
    id:            requireArg("id"),
  };

  console.log("\n── Sending Chăm Sóc & Thăm Hỏi Sức Khỏe (611468)...");
  console.log(`  Recipient: ${recipient.zaloId ? `uid=${recipient.zaloId}` : `phone=${recipient.phone}`}`);
  console.log(`  Params:`, params);

  const msgId = await sendPostCheckup(recipient, params);
  const path = recipient.zaloId ? "OA UID" : "ZBS phone";
  console.log(`\n  ✓ Sent via ${path} — msg_id=${msgId}`);
}

async function actionAppointmentReminder(recipient: ZaloRecipient): Promise<void> {
  const params = {
    customer_name:   requireArg("customer-name"),
    booking_date:    requireDateArg("booking-date"),
    booking_time:    requireArg("booking-time"),
    confirmation_id: requireArg("confirmation-id"),
  };

  console.log("\n── Sending Nhắc lịch khám trước 1 ngày (550633)...");
  console.log(`  Recipient: ${recipient.zaloId ? `uid=${recipient.zaloId}` : `phone=${recipient.phone}`}`);
  console.log(`  Params:`, params);

  const msgId = await sendAppointmentReminder(recipient, params);
  const path = recipient.zaloId ? "OA UID" : "ZBS phone";
  console.log(`\n  ✓ Sent via ${path} — msg_id=${msgId}`);
}

async function actionScheduleConfirm(recipient: ZaloRecipient): Promise<void> {
  const params = {
    customer_name:   requireArg("customer-name"),
    booking_date:    requireDateArg("booking-date"),
    booking_time:    requireArg("booking-time"),
    confirmation_id: requireArg("confirmation-id"),
  };

  console.log("\n── Sending Xác nhận đặt lịch hẹn (STUB — no template ID yet)...");
  console.log(`  Recipient: ${recipient.zaloId ? `uid=${recipient.zaloId}` : `phone=${recipient.phone}`}`);
  console.log(`  Params:`, params);

  const msgId = await sendScheduleConfirm(recipient, params);
  const path = recipient.zaloId ? "OA UID" : "ZBS phone";
  console.log(`\n  ✓ Sent via ${path} — msg_id=${msgId}`);
}

// ── Entry point ──────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const action = getArg("action");
  if (!action) {
    console.error("✗ Missing --action. Use: exam-confirm | post-checkup | appointment-reminder | schedule-confirm");
    process.exit(1);
  }

  const phone  = requireArg("phone");
  const zaloId = getArg("zalo-id") ?? null;

  const recipient: ZaloRecipient = { phone, zaloId };

  try {
    if (action === "exam-confirm") {
      await actionExamConfirm(recipient);
    } else if (action === "post-checkup") {
      await actionPostCheckup(recipient);
    } else if (action === "appointment-reminder") {
      await actionAppointmentReminder(recipient);
    } else if (action === "schedule-confirm") {
      await actionScheduleConfirm(recipient);
    } else {
      console.error(`✗ Unknown action: "${action}". Use: exam-confirm | post-checkup | appointment-reminder | schedule-confirm`);
      process.exit(1);
    }
  } catch (err) {
    console.error(`\n✗ Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  // Force-exit: the DB pool from zalo_messages logging keeps the process alive otherwise.
  process.exit(0);
}

main().catch((err: unknown) => {
  console.error("Fatal:", err);
  process.exit(1);
});
