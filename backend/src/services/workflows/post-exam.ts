/**
 * services/workflows/post-exam.ts — Post-examination workflow stage runner.
 *
 * Workflow: post_exam
 * Stages (in order):
 *   medicine_delivery → return_reminder → post_checkup → done
 *
 * Called by services/scheduler/ cron job (cron-post-exam-check).
 * Never runs on its own timer.
 *
 * Delivery modes:
 *   1. sendText()     — patient has linked zalo_contact_id (preferred)
 *   2. sendTemplate() — phone only, no OA connection (ZBS fallback)
 *   3. Skip + log     — no phone number
 */

import { query }                   from "../../db/client";
import { logger }                  from "../../shared/logger";
import {
  getPendingWorkflows,
  markRunning,
  advanceStage,
  completeWorkflow,
  failStage,
  refreshClientTags,
  type WorkflowWithClient,
}                                   from "../../shared/db/workflows";
import { sendText, sendTemplate }   from "../../shared/zalo/send";
import { lookupByPhone }            from "../../shared/zalo/contacts";
import { config }                   from "../../shared/config";

const SVC      = "workflow:post-exam";
const WORKFLOW = "post_exam";

// ── Message formatters ────────────────────────────────────────────────────────

interface MedicineRow {
  name:     string;
  quantity: number | null;
  unit:     string | null;
  usage:    string | null;
}

function formatMedicineList(
  clientName:    string | null,
  prescCode:     string,
  nextExamUnix:  number | null,
  medicines:     MedicineRow[],
): string {
  const name = clientName ?? "bạn";
  const lines: string[] = [
    `Xin chào ${name}!`,
    `Đây là danh sách thuốc theo đơn ${prescCode}:`,
    "",
  ];

  for (const m of medicines) {
    const qty  = m.quantity != null ? `${m.quantity} ${m.unit ?? ""}`.trim() : "";
    const desc = [qty, m.usage].filter(Boolean).join(" — ");
    lines.push(`• ${m.name}${desc ? ": " + desc : ""}`);
  }

  if (nextExamUnix) {
    const d = new Date(nextExamUnix * 1000);
    const dd = String(d.getDate()).padStart(2, "0");
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const yy = d.getFullYear();
    lines.push("", `Ngày tái khám: ${dd}/${mm}/${yy}`);
  }

  lines.push("", "Phòng khám Cơ Xương Khớp — 0968945045");
  return lines.join("\n");
}

function formatReturnReminder(
  clientName:   string | null,
  nextExamUnix: number,
): string {
  const name = clientName ?? "bạn";
  const d    = new Date(nextExamUnix * 1000);
  const dd   = String(d.getDate()).padStart(2, "0");
  const mm   = String(d.getMonth() + 1).padStart(2, "0");
  const yy   = d.getFullYear();
  return [
    `Xin chào ${name}!`,
    `Nhắc nhở: ngày mai (${dd}/${mm}/${yy}) là ngày tái khám của bạn.`,
    "Phòng khám mở cửa từ 7:30 – 11:30 và 13:30 – 17:30.",
    "Phòng khám Cơ Xương Khớp — 0968945045",
  ].join("\n");
}

function formatPostCheckup(clientName: string | null): string {
  const name = clientName ?? "bạn";
  return [
    `Xin chào ${name}!`,
    "Sau lần tái khám vừa rồi, bạn có cảm thấy khỏe hơn không?",
    "Vui lòng cho chúng tôi biết tình trạng sức khỏe của bạn.",
    "Phòng khám Cơ Xương Khớp — 0968945045",
  ].join("\n");
}

// ── Zalo delivery helper ──────────────────────────────────────────────────────

async function sendViaZalo(
  row:     WorkflowWithClient,
  text:    string,
  msgDesc: string,
): Promise<string | null> {
  const phone = row.client_phone_normalized;

  if (!phone) {
    logger.warn(SVC, `${row.id} skip ${msgDesc}: no phone number for patient_id=${row.patient_id}`);
    return null;
  }

  // Prefer direct OA text if we have a linked Zalo user
  const zaloUserId = await lookupByPhone(phone);

  if (zaloUserId) {
    return await sendText(zaloUserId, text);
  }

  // ZBS fallback
  return await sendTemplate(phone, config.zalo.zbsTemplateId(), { message: text });
}

// ── Stage handlers ────────────────────────────────────────────────────────────

async function handleMedicineDelivery(row: WorkflowWithClient): Promise<void> {
  await markRunning(row.id);

  try {
    const prescCode      = String(row.metadata?.prescription_code ?? "");
    const nextExamUnix   = row.metadata?.next_exam_date_unix as number | null ?? null;

    // Load medicines from DB
    const medsRes = await query<MedicineRow>(
      `SELECT name, quantity, unit, usage
       FROM vietmis_prescription_medicines
       WHERE prescription_code = $1
       ORDER BY sort_order`,
      [prescCode],
    );
    const medicines = medsRes.rows;

    const text = formatMedicineList(
      row.client_full_name,
      prescCode,
      nextExamUnix,
      medicines,
    );

    const msgId = await sendViaZalo(row, text, "medicine_delivery");

    // Advance to return_reminder, scheduled 1 day before next exam
    const scheduledAt = nextExamUnix
      ? new Date((nextExamUnix - 86400) * 1000)  // next_exam_date - 1 day
      : null;

    await advanceStage(row.id, "return_reminder", scheduledAt, {
      prescription_code:  prescCode,
      next_exam_date_unix: nextExamUnix,
      zalo_msg_id:        msgId,
    });
    await refreshClientTags(row.patient_id);

    logger.info(SVC, `${row.id} medicine_delivery ✓ → return_reminder scheduled=${scheduledAt?.toISOString() ?? "immediate"}`);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await failStage(row.id, error);
    await refreshClientTags(row.patient_id);
    logger.error(SVC, `${row.id} medicine_delivery failed: ${error}`);
  }
}

async function handleReturnReminder(row: WorkflowWithClient): Promise<void> {
  await markRunning(row.id);

  try {
    const nextExamUnix = row.metadata?.next_exam_date_unix as number | null ?? null;

    if (!nextExamUnix) {
      throw new Error("return_reminder: missing next_exam_date_unix in metadata");
    }

    const text  = formatReturnReminder(row.client_full_name, nextExamUnix);
    const msgId = await sendViaZalo(row, text, "return_reminder");

    // Advance to post_checkup, scheduled 3 days after next exam
    const scheduledAt = new Date((nextExamUnix + 3 * 86400) * 1000);

    await advanceStage(row.id, "post_checkup", scheduledAt, {
      prescription_code:   row.metadata?.prescription_code,
      next_exam_date_unix: nextExamUnix,
      awaiting_response:   false,
      zalo_msg_id:         msgId,
    });
    await refreshClientTags(row.patient_id);

    logger.info(SVC, `${row.id} return_reminder ✓ → post_checkup scheduled=${scheduledAt.toISOString()}`);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await failStage(row.id, error);
    await refreshClientTags(row.patient_id);
    logger.error(SVC, `${row.id} return_reminder failed: ${error}`);
  }
}

async function handlePostCheckup(row: WorkflowWithClient): Promise<void> {
  await markRunning(row.id);

  try {
    const text  = formatPostCheckup(row.client_full_name);
    const msgId = await sendViaZalo(row, text, "post_checkup");

    // Stay in post_checkup stage — awaiting chatbot/patient reply
    await advanceStage(row.id, "post_checkup", null, {
      ...row.metadata,
      awaiting_response: true,
      zalo_msg_id: msgId,
    });
    await refreshClientTags(row.patient_id);

    logger.info(SVC, `${row.id} post_checkup ✓ awaiting reply`);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await failStage(row.id, error);
    await refreshClientTags(row.patient_id);
    logger.error(SVC, `${row.id} post_checkup failed: ${error}`);
  }
}

// ── Main runner ───────────────────────────────────────────────────────────────

export async function runPostExamWorkflows(): Promise<void> {
  const rows = await getPendingWorkflows(WORKFLOW);
  if (rows.length === 0) return;

  logger.info(SVC, `Processing ${rows.length} pending post_exam workflow(s)`);

  for (const row of rows) {
    // Skip rows already awaiting a response (post_checkup stage, waiting for patient reply)
    if (row.stage === "post_checkup" && row.metadata?.awaiting_response === true) {
      continue;
    }

    switch (row.stage) {
      case "medicine_delivery": await handleMedicineDelivery(row); break;
      case "return_reminder":   await handleReturnReminder(row);   break;
      case "post_checkup":      await handlePostCheckup(row);      break;
      default:
        logger.warn(SVC, `${row.id} unknown stage: ${row.stage} — skipping`);
    }
  }
}
