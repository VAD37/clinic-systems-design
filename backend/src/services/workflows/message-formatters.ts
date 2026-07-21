/**
 * message-formatters.ts — Zalo message text formatters for patient workflow events.
 * Content is in Vietnamese. Do not alter wording without clinical approval.
 */

export interface MedicineRow {
  name:     string;
  quantity: string | number | null;
  unit:     string | null;
  usage:    string | null;
}

/** Format a Date as DD/MM/YYYY in Vietnam timezone (UTC+7). */
export function formatVnDate(d: Date): string {
  // Shift to VN local time for display
  const vn = new Date(d.getTime() + 7 * 3600_000);
  const dd = String(vn.getUTCDate()).padStart(2, "0");
  const mm = String(vn.getUTCMonth() + 1).padStart(2, "0");
  const yy = vn.getUTCFullYear();
  return `${dd}/${mm}/${yy}`;
}

/**
 * True when `s` is a strict `DD/MM/YYYY` string denoting a real calendar date.
 * ZBS type-11 DATE params (e.g. `next_date`, `date`) reject anything else with
 * -1124. Used as a pre-send guard so a malformed date is caught before Zalo,
 * never round-tripped into a -1124 (which used to store only an opaque message).
 */
export function isValidZbsDate(s: string): boolean {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (!m) return false;
  const dd = Number(m[1]);
  const mm = Number(m[2]);
  const yy = Number(m[3]);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return false;
  // Reject impossible days (e.g. 31/02/2026) by round-tripping through Date.
  const dt = new Date(Date.UTC(yy, mm - 1, dd));
  return dt.getUTCFullYear() === yy && dt.getUTCMonth() === mm - 1 && dt.getUTCDate() === dd;
}

// ZBS template DATE fields (type 11) reject empty strings with -1124. Even when
// underlying data is missing, every param must be a non-empty DD/MM/YYYY string
// or the whole send fails. Fallback to today / +7 days so the message still goes
// out — same pattern as handle-prescription-delivery's null-next_exam_date path.
const FALLBACK_NEXT_EXAM_DAYS = 7;

export function buildFollowupTemplateParams(
  clientName: string | null,
  prescCode: string,
  doctorName: string | null,
  nextExamDate: Date | null,
  prescriptionCreatedAt: Date | null,
): Record<"customer_name" | "id" | "doctor_name" | "next_date" | "date", string> {
  const name = (clientName ?? "bạn").trim() || "bạn";
  const doctor = (doctorName ?? "").trim() || "Bác sĩ phòng khám";

  const effectiveNextExam =
    nextExamDate ?? new Date(Date.now() + FALLBACK_NEXT_EXAM_DAYS * 86400_000);
  const effectiveCreatedAt = prescriptionCreatedAt ?? new Date();

  return {
    customer_name: name,
    id:            prescCode,
    doctor_name:   doctor,
    next_date:     formatVnDate(effectiveNextExam),
    date:          formatVnDate(effectiveCreatedAt),
  };
}

export function formatMedicineList(
  clientName:   string | null,
  prescCode:    string,
  nextExamDate: Date | null,
  medicines:    MedicineRow[],
): string {
  const name  = clientName ?? "bạn";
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

  if (nextExamDate) {
    lines.push("", `Ngày tái khám: ${formatVnDate(nextExamDate)}`);
  }

  lines.push("", "Phòng khám Cơ Xương Khớp — 0968945045");
  return lines.join("\n");
}

export function formatAppointmentReminder(
  clientName:   string | null,
  nextExamDate: Date,
): string {
  const name = clientName ?? "bạn";
  return [
    `Xin chào ${name}!`,
    `Nhắc nhở: ngày mai (${formatVnDate(nextExamDate)}) là ngày tái khám của bạn.`,
    "Phòng khám mở cửa từ 7:30 – 11:30 và 13:30 – 17:30.",
    "Phòng khám Cơ Xương Khớp — 0968945045",
  ].join("\n");
}

export function formatPostCheckup(clientName: string | null): string {
  const name = clientName ?? "bạn";
  return [
    `Xin chào ${name}!`,
    "Sau lần tái khám vừa rồi, bạn có cảm thấy khỏe hơn không?",
    "Vui lòng cho chúng tôi biết tình trạng sức khỏe của bạn.",
    "Phòng khám Cơ Xương Khớp — 0968945045",
  ].join("\n");
}
