/**
 * shared/zalo/templates.ts — Typed send helpers for registered ZBS templates.
 *
 * Template IDs are fixed post-registration and hardcoded here.
 * Callers get fully-typed param structs instead of raw Record<string, unknown>.
 *
 * Routing logic:
 *   - If recipient.zaloId is provided → send via OA API UID path (sendTemplateByUid)
 *   - Otherwise → send via ZBS phone path (sendTemplate)
 *
 * All required fields are validated before sending. Any null or empty string throws
 * an Error — callers are responsible for handling the skip/retry.
 *
 * Never import from services/ — this is a shared library.
 */

import { sendTemplate, sendTemplateByUid } from "./send";
import { ZaloApiError } from "./errors";
import { logger } from "../logger";
import { isZaloMockEnabled, MOCK_PHONE, MOCK_UID } from "../db/zalo-mock";

// ── Registered template IDs ─────────────────────────────────────────────────

/** Hardcoded ZBS template IDs. Empty string = not yet registered → sends will be skipped. */
export const TEMPLATE_ID = {
  examConfirm:         "563442",
  postCheckup:         "563759",
  appointmentReminder: "", // TODO: register template and fill ID
  scheduleConfirm:     "565519",
} as const;

// ── Recipient ────────────────────────────────────────────────────────────────

export interface ZaloRecipient {
  phone:   string;
  zaloId?: string | null;
}

// ── Param types ──────────────────────────────────────────────────────────────

/**
 * ID mẫu ZBS 563442 — "Thông Báo Sau Khám"
 *
 * Template body:
 *   Bệnh nhân: <customer_name>
 *   Mã đơn:    <id>
 *   Bác sĩ:    <doctor_name>
 *   Hẹn tái khám: <next_date>
 */
export interface ExamConfirmParams extends Record<string, unknown> {
  customer_name: string; // Bệnh nhân
  id:            string; // Mã đơn
  doctor_name:   string; // Bác sĩ
  next_date:     Date;   // Hẹn tái khám → auto-formatted DD/MM/YYYY
}

/**
 * ID mẫu ZBS 563759 — "Chăm Sóc & Thăm Hỏi Sức Khỏe"
 *
 * Template body:
 *   Xin chào <customer_name>. Bạn có lịch hẹn tái khám ngày <next_date>.
 *   Bác sĩ <doctor_name> muốn hỏi thăm sức khoẻ...
 *   Ngày khám: <date>
 *   Mã khám:   <id>
 */
export interface PostCheckupParams extends Record<string, unknown> {
  customer_name: string; // Xin chào <customer_name>
  doctor_name:   string; // Bác sĩ <doctor_name>
  next_date:     Date;   // Lịch hẹn tái khám → auto-formatted DD/MM/YYYY
  date:          Date;   // Ngày khám → auto-formatted DD/MM/YYYY
  id:            string; // Mã khám
}

/**
 * ID mẫu ZBS 550633 — "Nhắc lịch khám trước 1 ngày v2"
 *
 * Template body:
 *   Nhắc lịch hẹn ngày <booking_date>.
 *   Bệnh nhân: <customer_name>
 */
export interface AppointmentReminderParams extends Record<string, unknown> {
  customer_name:   string; // Tên bệnh nhân
  booking_date:    Date;   // Ngày hẹn khám → auto-formatted DD/MM/YYYY
  booking_time:    string; // Giờ hẹn khám (HH:MM)
  confirmation_id: string; // Mã xác nhận
}

/**
 * ID mẫu ZBS 565519 — "Xác nhận đặt lịch hẹn khám"
 *
 * Template body (planned):
 *   Lịch hẹn của <customer_name> vào ngày <booking_date> lúc <booking_time> đã được xác nhận.
 */
export interface ScheduleConfirmParams extends Record<string, unknown> {
  customer_name:   string; // Tên bệnh nhân
  booking_date:    Date;   // Ngày hẹn → auto-formatted DD/MM/YYYY
  booking_time:    string; // Giờ hẹn (HH:MM)
  confirmation_id: string; // Mã xác nhận
}

// ── Date formatting ──────────────────────────────────────────────────────────

/** Format a Date as DD/MM/YYYY in Vietnam timezone (UTC+7). */
function formatVnDate(d: Date): string {
  const vn = new Date(d.getTime() + 7 * 3600_000);
  const dd = String(vn.getUTCDate()).padStart(2, "0");
  const mm = String(vn.getUTCMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${vn.getUTCFullYear()}`;
}

/** Shallow-clone params, converting any Date values in the named fields to DD/MM/YYYY strings. */
function formatDateFields(
  params: Record<string, unknown>,
  fields: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...params };
  for (const f of fields) {
    if (out[f] instanceof Date) out[f] = formatVnDate(out[f] as Date);
  }
  return out;
}

// ── Null/empty guard ─────────────────────────────────────────────────────────

function assertAllFields(params: Record<string, unknown>, templateName: string): void {
  const empty = Object.entries(params)
    .filter(([, v]) => v === null || v === undefined || (typeof v === "string" && v.trim() === ""))
    .map(([k]) => k);

  if (empty.length > 0) {
    throw new Error(
      `[${templateName}] Cannot send — missing required fields: ${empty.join(", ")}`,
    );
  }
}

// ── Internal routing ─────────────────────────────────────────────────────────

/**
 * Route template send to UID path first, fall back to ZBS phone path on delivery/permission failure.
 * Errors that warrant fallback: delivery failures (user not following OA, blocked, etc.)
 * or permission errors (template not supported for UID, OA lacks permission).
 * All other errors (auth, quota, template config, payment) propagate to the caller.
 */
async function dispatch(
  recipient:  ZaloRecipient,
  templateId: string,
  params:     Record<string, unknown>,
): Promise<string> {
  // Mock mode: redirect all template messages to the test account
  if (await isZaloMockEnabled()) {
    logger.info("zalo:templates", `[MOCK] redirecting send to test account (${MOCK_UID})`);
    recipient = { phone: MOCK_PHONE, zaloId: MOCK_UID };
  }

  if (!recipient.zaloId) {
    return sendTemplate(recipient.phone, templateId, params);
  }

  try {
    return await sendTemplateByUid(recipient.zaloId, templateId, params);
  } catch (err) {
    if (
      err instanceof ZaloApiError &&
      (err.isDeliveryError || err.isPermissionError)
    ) {
      logger.warn(
        "zalo:templates",
        `UID send failed (${err.code}), falling back to ZBS phone path`,
        { zaloId: recipient.zaloId, templateId, code: err.code },
      );
      return sendTemplate(recipient.phone, templateId, params);
    }
    throw err;
  }
}

// ── Send helpers ─────────────────────────────────────────────────────────────

/**
 * Send exam confirmation after a patient visit.
 * ZBS template 563442 — "Thông Báo Sau Khám"
 *
 * Prefers UID delivery if recipient.zaloId is provided.
 * Throws if any required field is null or empty.
 */
export async function sendExamConfirm(
  recipient: ZaloRecipient,
  params:    ExamConfirmParams,
): Promise<string> {
  const p = formatDateFields(params, ["next_date"]);
  assertAllFields(p, "ExamConfirm/563442");
  return dispatch(recipient, TEMPLATE_ID.examConfirm, p);
}

/**
 * Send post-checkup health follow-up message.
 * ZBS template 563759 — "Chăm Sóc & Thăm Hỏi Sức Khỏe"
 *
 * Prefers UID delivery if recipient.zaloId is provided.
 * Throws if any required field is null or empty.
 */
export async function sendPostCheckup(
  recipient: ZaloRecipient,
  params:    PostCheckupParams,
): Promise<string> {
  const p = formatDateFields(params, ["next_date", "date"]);
  assertAllFields(p, "PostCheckup/563759");
  return dispatch(recipient, TEMPLATE_ID.postCheckup, p);
}

/**
 * Send appointment reminder the day before the visit.
 * ZBS template 550633 — "Nhắc lịch khám trước 1 ngày v2"
 *
 * Prefers UID delivery if recipient.zaloId is provided.
 * Throws if any required field is null or empty.
 */
export async function sendAppointmentReminder(
  recipient: ZaloRecipient,
  params:    AppointmentReminderParams,
): Promise<string> {
  const p = formatDateFields(params, ["booking_date"]);
  assertAllFields(p, "AppointmentReminder/550633");
  return dispatch(recipient, TEMPLATE_ID.appointmentReminder, p);
}

/**
 * Send schedule confirmation after booking.
 * ZBS template 565519 — "Xác nhận đặt lịch hẹn khám"
 *
 * Prefers UID delivery if recipient.zaloId is provided.
 * Throws if any required field is null or empty.
 */
export async function sendScheduleConfirm(
  recipient: ZaloRecipient,
  params:    ScheduleConfirmParams,
): Promise<string> {
  const p = formatDateFields(params, ["booking_date"]);
  assertAllFields(p, "ScheduleConfirm/565519");
  return dispatch(recipient, TEMPLATE_ID.scheduleConfirm, p);
}
