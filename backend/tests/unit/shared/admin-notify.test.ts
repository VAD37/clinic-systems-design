import { describe, test, expect, vi, beforeEach } from "vitest";

// Mock the send module BEFORE importing the SUT so notifyAdminsOfNewSchedule
// picks up the spy. The pure formatter doesn't touch this, so the formatter
// tests still exercise the real code path. vi.hoisted is required because
// vi.mock is lifted to the top of the file — a plain const declaration would
// not be initialized in time.
const { sendTextMock } = vi.hoisted(() => ({
  sendTextMock: vi.fn(async (_uid: string, _text: string) => "fake-message-id"),
}));
vi.mock("../../../src/shared/zalo/send", () => ({
  sendText: sendTextMock,
}));

// The allowlist now comes from config.zalo.admins (parsed from ZALO_ADMIN_ALLOWLIST),
// which is empty in the test env. Inject a deterministic test allowlist by spreading
// the real config (keeps logging.* etc. intact for the transitively-imported logger)
// and overriding only zalo.admins.
vi.mock("../../../src/shared/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/shared/config")>();
  return {
    ...actual,
    config: {
      ...actual.config,
      zalo: {
        ...actual.config.zalo,
        admins: [
          { name: "Admin (dev)",  uid: "0000000000000000000", oaId: "1341741548753187671", receivesNotifications: false },
          { name: "Clinic Admin", uid: "0000000000000000001", oaId: "1341741548753187671", receivesNotifications: true  },
        ],
      },
    },
  };
});

import {
  allAdmins,
  activeAdmins,
  formatScheduleMessages,
  notifyAdminsOfNewSchedule,
  type AdminScheduleNotice,
} from "../../../src/shared/zalo/admin-notify";

const ZALO_HARD_LIMIT = 2000;

describe("admin allowlist (driven by mocked config.zalo.admins)", () => {
  test("contains at least one active admin", () => {
    expect(activeAdmins().length).toBeGreaterThan(0);
  });

  test("every entry has uid + oaId + name", () => {
    for (const a of allAdmins()) {
      expect(a.uid).toMatch(/^\d{10,}$/);
      expect(a.oaId).toMatch(/^\d{10,}$/);
      expect(a.name.trim().length).toBeGreaterThan(0);
    }
  });

  test("Admin (dev) is in the list", () => {
    const dung = allAdmins().find((a) => a.name === "Admin (dev)");
    expect(dung).toBeDefined();
    expect(dung?.uid).toBe("0000000000000000000");
  });

  test("activeAdmins() filters out receivesNotifications=false", () => {
    const inactive = allAdmins().filter((a) => !a.receivesNotifications);
    const active   = activeAdmins();
    for (const a of inactive) {
      expect(active.find((x) => x.uid === a.uid)).toBeUndefined();
    }
  });
});

describe("formatScheduleMessages", () => {
  const base: AdminScheduleNotice = {
    customer_name:   "Nguyen Van A",
    phone:           "0900000000",
    scheduled_at:    new Date("2026-05-12T09:30:00+07:00"),
    symptoms:        "Dau lung 3 thang",
    additional_help: null,
    confirmation_id: 42,
  };

  test("single message when everything fits — header + Bệnh only", () => {
    const msgs = formatScheduleMessages(base);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toBe(
      "Khách hẹn: Nguyen Van A - 0900000000. 12/05/2026 09:30.\nBệnh: Dau lung 3 thang",
    );
  });

  test("single message with note when additional_help is present and fits", () => {
    const msgs = formatScheduleMessages({ ...base, additional_help: "Mang theo nguoi than" });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toBe(
      "Khách hẹn: Nguyen Van A - 0900000000. 12/05/2026 09:30.\n" +
      "Bệnh: Dau lung 3 thang\n" +
      "note: Mang theo nguoi than",
    );
  });

  test("uses VN timezone for the date", () => {
    // 22:00 UTC = 05:00 next day VN
    const notice: AdminScheduleNotice = {
      ...base,
      scheduled_at: new Date("2026-05-12T22:00:00Z"),
    };
    expect(formatScheduleMessages(notice)[0]).toContain("13/05/2026 05:00");
  });

  test("missing phone omits the phone segment from the header", () => {
    const msgs = formatScheduleMessages({ ...base, phone: null });
    expect(msgs[0]).toBe("Khách hẹn: Nguyen Van A. 12/05/2026 09:30.\nBệnh: Dau lung 3 thang");
    expect(msgs[0]).not.toContain("(không có)");
    expect(msgs[0]).not.toContain(" - ");
  });

  test("strips whitespace from phone so Zalo auto-links it as tappable", () => {
    const msgs = formatScheduleMessages({ ...base, phone: "0900 000 000" });
    expect(msgs[0]).toContain("- 0900000000.");
    expect(msgs[0]).not.toContain("0900 000 000");
  });

  test("phone of only whitespace omits the phone segment", () => {
    const msgs = formatScheduleMessages({ ...base, phone: "   " });
    expect(msgs[0]).toBe("Khách hẹn: Nguyen Van A. 12/05/2026 09:30.\nBệnh: Dau lung 3 thang");
    expect(msgs[0]).not.toContain(" - ");
  });

  test("omits Bệnh line entirely when symptoms is whitespace", () => {
    const msgs = formatScheduleMessages({ ...base, symptoms: "   " });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).not.toContain("Bệnh:");
  });

  test("omits note line when additional_help is null", () => {
    expect(formatScheduleMessages(base)[0]).not.toContain("note:");
  });

  test("omits note line when additional_help is whitespace", () => {
    const msgs = formatScheduleMessages({ ...base, additional_help: "   " });
    expect(msgs[0]).not.toContain("note:");
  });

  test("splits Bệnh into a separate message when it overflows the first", () => {
    const longSymptoms = "x".repeat(1750);
    const msgs = formatScheduleMessages({ ...base, symptoms: longSymptoms });
    expect(msgs.length).toBeGreaterThanOrEqual(2);
    expect(msgs[0]).toMatch(/^Khách hẹn:/);
    expect(msgs[0]).not.toContain("Bệnh:");
    expect(msgs[1]).toMatch(/^Bệnh:/);
    for (const m of msgs) expect(m.length).toBeLessThanOrEqual(ZALO_HARD_LIMIT);
  });

  test("splits note into its own message when both Bệnh and note can't share", () => {
    const longSymptoms = "x".repeat(1900);
    const msgs = formatScheduleMessages({
      ...base,
      symptoms:        longSymptoms,
      additional_help: "Mang theo BHYT",
    });
    expect(msgs).toHaveLength(3);
    expect(msgs[0]).toMatch(/^Khách hẹn:/);
    expect(msgs[1]).toMatch(/^Bệnh:/);
    expect(msgs[2]).toBe("note: Mang theo BHYT");
  });

  test("truncates a single line that exceeds the per-message limit", () => {
    const absurdSymptoms = "y".repeat(5000);
    const msgs = formatScheduleMessages({ ...base, symptoms: absurdSymptoms });
    const benhMsg = msgs.find((m) => m.startsWith("Bệnh:"));
    expect(benhMsg).toBeDefined();
    expect(benhMsg!).toMatch(/\.\.\.$/);
    expect(benhMsg!.length).toBeLessThanOrEqual(ZALO_HARD_LIMIT);
  });

  test("every message stays within Zalo's 2000-char hard limit", () => {
    const msgs = formatScheduleMessages({
      ...base,
      customer_name:   "x".repeat(200),
      symptoms:        "y".repeat(3000),
      additional_help: "z".repeat(3000),
    });
    for (const m of msgs) expect(m.length).toBeLessThanOrEqual(ZALO_HARD_LIMIT);
  });
});

describe("notifyAdminsOfNewSchedule", () => {
  const base: AdminScheduleNotice = {
    customer_name:   "Nguyen Van A",
    phone:           "0900000000",
    scheduled_at:    new Date("2026-05-12T09:30:00+07:00"),
    symptoms:        "Dau lung 3 thang",
    additional_help: null,
    confirmation_id: 42,
  };

  beforeEach(() => {
    sendTextMock.mockClear();
  });

  test("skips sending when phone is null", async () => {
    await notifyAdminsOfNewSchedule({ ...base, phone: null });
    expect(sendTextMock).not.toHaveBeenCalled();
  });

  test("skips sending when phone is empty string", async () => {
    await notifyAdminsOfNewSchedule({ ...base, phone: "" });
    expect(sendTextMock).not.toHaveBeenCalled();
  });

  test("skips sending when phone is only whitespace", async () => {
    await notifyAdminsOfNewSchedule({ ...base, phone: "   " });
    expect(sendTextMock).not.toHaveBeenCalled();
  });

  test("sends when phone is present", async () => {
    await notifyAdminsOfNewSchedule(base);
    expect(sendTextMock).toHaveBeenCalled();
    // Confirm the stripped phone made it into the outbound text
    const [, text] = sendTextMock.mock.calls[0]!;
    expect(text).toContain("0900000000");
  });
});
