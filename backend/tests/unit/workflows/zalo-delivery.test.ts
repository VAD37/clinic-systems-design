/**
 * Unit tests for defaultZaloSend (workflow ZBS template send wrapper).
 *
 * F3 audit: handlers call defaultZaloSend → sendTemplate(phone, ...) directly,
 * bypassing the assertAllFields guard in shared/zalo/templates.ts. That allows
 * empty strings/null in template params to leak to ZBS and trigger -1124 errors.
 *
 * defaultZaloSend must reject (return null without calling sendTemplate) when:
 *  - phone is missing
 *  - templateType is missing
 *  - any template param is null, undefined, or empty/whitespace string
 *
 * Run: npx vitest run --project=unit tests/unit/workflows/zalo-delivery.test.ts
 */

import { describe, test, expect, vi, beforeEach } from "vitest";

vi.mock("../../../src/shared/zalo/send", () => ({
  sendTemplate: vi.fn(async () => "fake-msg-id"),
}));

import { sendTemplate } from "../../../src/shared/zalo/send";
import { defaultZaloSend } from "../../../src/services/workflows/zalo-delivery";

const mockSendTemplate = sendTemplate as unknown as ReturnType<typeof vi.fn>;

const VALID_PARAMS = {
  customer_name: "Trần Thị B",
  id:            "DT260225004",
  doctor_name:   "BS Nguyễn",
  next_date:     "15/05/2026",
};

beforeEach(() => {
  mockSendTemplate.mockClear();
});

describe("defaultZaloSend — phone/template guards", () => {
  test("returns null and does NOT call sendTemplate when phone is null", async () => {
    const result = await defaultZaloSend(null, null, "txt", "examConfirm", VALID_PARAMS);
    expect(result).toBeNull();
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test("returns null when phone is empty string", async () => {
    const result = await defaultZaloSend(null, "", "txt", "examConfirm", VALID_PARAMS);
    expect(result).toBeNull();
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test("returns null when templateType is undefined", async () => {
    const result = await defaultZaloSend(null, "+84900000000", "txt", undefined, VALID_PARAMS);
    expect(result).toBeNull();
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });
});

describe("defaultZaloSend — F3: rejects empty template params", () => {
  test("rejects when a string param is empty (would trigger ZBS -1124)", async () => {
    const result = await defaultZaloSend(
      null, "+84900000000", "txt", "examConfirm",
      { ...VALID_PARAMS, next_date: "" },
    );
    expect(result).toBeNull();
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test("rejects when a string param is whitespace only", async () => {
    const result = await defaultZaloSend(
      null, "+84900000000", "txt", "examConfirm",
      { ...VALID_PARAMS, doctor_name: "   " },
    );
    expect(result).toBeNull();
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test("rejects when a param is null", async () => {
    const result = await defaultZaloSend(
      null, "+84900000000", "txt", "examConfirm",
      { ...VALID_PARAMS, customer_name: null as unknown as string },
    );
    expect(result).toBeNull();
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test("rejects when a param is undefined", async () => {
    const result = await defaultZaloSend(
      null, "+84900000000", "txt", "examConfirm",
      { ...VALID_PARAMS, id: undefined as unknown as string },
    );
    expect(result).toBeNull();
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test("forwards to sendTemplate with all valid params", async () => {
    const result = await defaultZaloSend(
      null, "+84900000000", "txt", "examConfirm", VALID_PARAMS,
    );
    expect(result).toBe("fake-msg-id");
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
    expect(mockSendTemplate).toHaveBeenCalledWith(
      "+84900000000", "611469", VALID_PARAMS,
    );
  });

  test("rejects when reminder template is configured but ID is empty (unregistered)", async () => {
    // appointmentReminder TEMPLATE_ID is "" until registered — must not call sendTemplate.
    const result = await defaultZaloSend(
      null, "+84900000000", "txt", "reminder", VALID_PARAMS,
    );
    expect(result).toBeNull();
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });
});

describe("defaultZaloSend — rejects malformed DATE params (pre-empts ZBS -1124)", () => {
  test("rejects when next_date is not DD/MM/YYYY (ISO leaked through)", async () => {
    const result = await defaultZaloSend(
      null, "+84900000000", "txt", "examConfirm",
      { ...VALID_PARAMS, next_date: "2026-05-15" },
    );
    expect(result).toBeNull();
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test("rejects an impossible calendar date", async () => {
    const result = await defaultZaloSend(
      null, "+84900000000", "txt", "examConfirm",
      { ...VALID_PARAMS, next_date: "31/02/2026" },
    );
    expect(result).toBeNull();
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  test("still forwards a valid DD/MM/YYYY date", async () => {
    const result = await defaultZaloSend(
      null, "+84900000000", "txt", "examConfirm",
      { ...VALID_PARAMS, next_date: "15/05/2026" },
    );
    expect(result).toBe("fake-msg-id");
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
  });
});
