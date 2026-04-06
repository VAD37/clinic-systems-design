/**
 * Unit tests for workflow message formatters and event payload parsing.
 * No DB required — pure functions only.
 *
 * Run: npx vitest run --project=unit tests/unit/workflows/message-formatters.test.ts
 */

import { describe, test, expect } from "vitest";
import {
  formatMedicineList,
  formatAppointmentReminder,
  formatPostCheckup,
} from "../../../src/services/workflows/message-formatters";
import { parseEventPayload } from "../../../src/services/workflows/event-schemas";
import { TEST_EXAM_MEDICINES } from "../patient/bn260225002.expected";

// ── formatMedicineList ────────────────────────────────────────────────────────

describe("formatMedicineList", () => {
  const PRESC = "DT99020001";
  const NEXT_EXAM = new Date("2026-05-01T00:00:00Z"); // midnight UTC = 07:00 VN = 01/05/2026

  test("includes greeting, presc code, all medicines, exam date, hotline", () => {
    const text = formatMedicineList("Nguyễn Văn A", PRESC, NEXT_EXAM, TEST_EXAM_MEDICINES);

    expect(text).toContain("Xin chào Nguyễn Văn A!");
    expect(text).toContain(PRESC);
    expect(text).toContain("Meloxicam 7.5mg");
    expect(text).toContain("Glucosamin 500mg");
    expect(text).toContain("Vitamin D3 1000IU");
    expect(text).toContain("Canxi Dạng Sủi");
    expect(text).toContain("01/05/2026"); // VN date
    expect(text).toContain("0968945045");
  });

  test("uses 'bạn' when clientName is null", () => {
    const text = formatMedicineList(null, PRESC, NEXT_EXAM, TEST_EXAM_MEDICINES);
    expect(text).toContain("Xin chào bạn!");
  });

  test("omits exam date line when nextExamDate is null", () => {
    const text = formatMedicineList("Test", PRESC, null, TEST_EXAM_MEDICINES);
    expect(text).not.toContain("Ngày tái khám");
  });

  test("formats medicine with quantity and usage", () => {
    const text = formatMedicineList("Test", PRESC, null, [
      { name: "Paracetamol 500mg", quantity: 20, unit: "viên", usage: "2 viên/ngày" },
    ]);
    expect(text).toContain("• Paracetamol 500mg: 20 viên — 2 viên/ngày");
  });

  test("formats medicine with null quantity/unit/usage gracefully", () => {
    const text = formatMedicineList("Test", PRESC, null, [
      { name: "Thuốc X", quantity: null, unit: null, usage: null },
    ]);
    expect(text).toContain("• Thuốc X");
    // no colon if no desc
    expect(text).not.toContain("Thuốc X:");
  });
});

// ── formatAppointmentReminder ─────────────────────────────────────────────────

describe("formatAppointmentReminder", () => {
  test("includes greeting, date formatted as DD/MM/YYYY VN, opening hours, hotline", () => {
    // 2026-05-01T00:00:00Z = 07:00 VN time → date is still 01/05/2026
    const text = formatAppointmentReminder("Trần Thị B", new Date("2026-05-01T00:00:00Z"));

    expect(text).toContain("Xin chào Trần Thị B!");
    expect(text).toContain("01/05/2026");
    expect(text).toContain("7:30");
    expect(text).toContain("0968945045");
  });

  test("VN timezone: UTC 2026-04-30T17:00:00Z is 2026-05-01 in VN (+7)", () => {
    // 17:00 UTC → 00:00 VN next day
    const text = formatAppointmentReminder(null, new Date("2026-04-30T17:00:00Z"));
    expect(text).toContain("01/05/2026");
  });

  test("VN timezone: UTC 2026-04-30T16:59:00Z is still 2026-04-30 in VN", () => {
    // 16:59 UTC → 23:59 VN same day
    const text = formatAppointmentReminder(null, new Date("2026-04-30T16:59:00Z"));
    expect(text).toContain("30/04/2026");
  });

  test("uses 'bạn' when clientName is null", () => {
    const text = formatAppointmentReminder(null, new Date("2026-05-01T00:00:00Z"));
    expect(text).toContain("Xin chào bạn!");
  });
});

// ── formatPostCheckup ─────────────────────────────────────────────────────────

describe("formatPostCheckup", () => {
  test("includes greeting, question, hotline", () => {
    const text = formatPostCheckup("Lê Văn C");
    expect(text).toContain("Xin chào Lê Văn C!");
    expect(text).toContain("tái khám");
    expect(text).toContain("0968945045");
  });

  test("uses 'bạn' when clientName is null", () => {
    const text = formatPostCheckup(null);
    expect(text).toContain("Xin chào bạn!");
  });
});

// ── parseEventPayload ─────────────────────────────────────────────────────────

describe("parseEventPayload", () => {
  test("prescription_delivery: parses next_exam_date_iso string", () => {
    const result = parseEventPayload("prescription_delivery", {
      next_exam_date_iso: "2026-05-01T00:00:00.000Z",
    });
    expect(result.next_exam_date_iso).toBe("2026-05-01T00:00:00.000Z");
  });

  test("prescription_delivery: parses legacy next_exam_date_unix number", () => {
    const unixSec = 1777334400; // 2026-04-28T00:00:00Z
    const result = parseEventPayload("prescription_delivery", {
      next_exam_date_unix: unixSec,
    });
    expect(typeof result.next_exam_date_iso).toBe("string");
    expect(result.next_exam_date_iso).toContain("2026-04-28");
  });

  test("prescription_delivery: returns null iso when no date fields present", () => {
    const result = parseEventPayload("prescription_delivery", {});
    expect(result.next_exam_date_iso).toBeNull();
  });

  test("appointment_reminder: parses next_exam_date_iso", () => {
    const result = parseEventPayload("appointment_reminder", {
      next_exam_date_iso: "2026-06-01T00:00:00.000Z",
    });
    expect(result.next_exam_date_iso).toBe("2026-06-01T00:00:00.000Z");
  });

  test("post_checkup: returns empty object", () => {
    const result = parseEventPayload("post_checkup", {});
    expect(result).toEqual({});
  });

  test("throws when raw is not an object", () => {
    expect(() => parseEventPayload("prescription_delivery", null)).toThrow();
    expect(() => parseEventPayload("prescription_delivery", "bad")).toThrow();
  });

  test("throws on unknown event type", () => {
    // @ts-expect-error testing runtime guard
    expect(() => parseEventPayload("unknown_type", {})).toThrow("Unknown event type");
  });
});
