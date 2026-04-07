/**
 * shared/zalo/templates.ts — Typed send helpers for registered ZBS templates.
 *
 * Template IDs are fixed post-registration and hardcoded here.
 * Callers get fully-typed param structs instead of raw Record<string, unknown>.
 *
 * Never import from services/ — this is a shared library.
 */

import { sendTemplate } from "./send";

// ── Registered template IDs ──────────────────────────────────────────────────

const TEMPLATE_ID = {
  examConfirm: "563442",
  postCheckup: "563759",
} as const;

// ── Param types ──────────────────────────────────────────────────────────────

export interface ExamConfirmParams extends Record<string, unknown> {
  customer_name: string; // Bệnh nhân
  id:            string; // Mã đơn
  doctor_name:   string; // Bác sĩ
  next_date:     string; // Hẹn tái khám (DD/MM/YYYY)
}

export interface PostCheckupParams extends Record<string, unknown> {
  customer_name: string; // Xin chào <customer_name>
  time_passed:   string; // e.g. "3 ngày", "1 tuần"
  doctor_name:   string; // Bác sĩ <doctor_name>
}

// ── Send helpers ─────────────────────────────────────────────────────────────

/**
 * Send exam confirmation after a patient visit.
 * ZBS template 563442 — "Xác Nhận Khám"
 *
 * @param phone  — Vietnamese phone number (any format, normalized internally)
 * @param params — template parameters
 */
export async function sendExamConfirm(
  phone:  string,
  params: ExamConfirmParams,
): Promise<string> {
  return sendTemplate(phone, TEMPLATE_ID.examConfirm, params);
}

/**
 * Send post-checkup health follow-up.
 * ZBS template 563759 — "Hỏi thăm sức khỏe"
 *
 * @param phone  — Vietnamese phone number (any format, normalized internally)
 * @param params — template parameters
 */
export async function sendPostCheckup(
  phone:  string,
  params: PostCheckupParams,
): Promise<string> {
  return sendTemplate(phone, TEMPLATE_ID.postCheckup, params);
}
