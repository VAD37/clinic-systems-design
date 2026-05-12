import { describe, test, expect } from "vitest";
import {
  ZALO_ADMINS,
  activeAdmins,
  formatScheduleMessage,
  type AdminScheduleNotice,
} from "../../../src/shared/zalo/admin-notify";

describe("admin allowlist", () => {
  test("contains at least one active admin", () => {
    expect(activeAdmins().length).toBeGreaterThan(0);
  });

  test("every entry has uid + oaId + name", () => {
    for (const a of ZALO_ADMINS) {
      expect(a.uid).toMatch(/^\d{10,}$/);
      expect(a.oaId).toMatch(/^\d{10,}$/);
      expect(a.name.trim().length).toBeGreaterThan(0);
    }
  });

  test("Admin (dev) is in the list", () => {
    const dung = ZALO_ADMINS.find((a) => a.name === "Admin (dev)");
    expect(dung).toBeDefined();
    expect(dung?.uid).toBe("0000000000000000000");
  });

  test("activeAdmins() filters out receivesNotifications=false", () => {
    const inactive = ZALO_ADMINS.filter((a) => !a.receivesNotifications);
    const active   = activeAdmins();
    for (const a of inactive) {
      expect(active.find((x) => x.uid === a.uid)).toBeUndefined();
    }
  });
});

describe("formatScheduleMessage", () => {
  const base: AdminScheduleNotice = {
    customer_name:   "Nguyen Van A",
    phone:           "0900000000",
    scheduled_at:    new Date("2026-05-12T09:30:00+07:00"),
    symptoms:        "Dau lung 3 thang",
    confirmation_id: 42,
  };

  test("matches the exact 2-line shape: '<name> - <phone> . <datetime>.\\n<symptoms>'", () => {
    expect(formatScheduleMessage(base)).toBe(
      "Nguyen Van A - 0900000000 . 12/05/2026 09:30.\nDau lung 3 thang",
    );
  });

  test("uses VN timezone for the date", () => {
    // 22:00 UTC = 05:00 next day VN
    const notice: AdminScheduleNotice = {
      ...base,
      scheduled_at: new Date("2026-05-12T22:00:00Z"),
    };
    expect(formatScheduleMessage(notice)).toContain("13/05/2026 05:00");
  });

  test("renders missing phone as placeholder", () => {
    const notice: AdminScheduleNotice = { ...base, phone: null };
    expect(formatScheduleMessage(notice)).toBe(
      "Nguyen Van A - (khong co) . 12/05/2026 09:30.\nDau lung 3 thang",
    );
  });

  test("truncates long symptoms with ellipsis", () => {
    const longSymptoms = "x".repeat(800);
    const msg = formatScheduleMessage({ ...base, symptoms: longSymptoms });
    expect(msg).toContain("...");
    expect(msg.length).toBeLessThan(700);
  });

  test("stays well under Zalo's 2000-char message limit", () => {
    const msg = formatScheduleMessage({
      ...base,
      customer_name: "x".repeat(200),
      symptoms:      "y".repeat(2000),
    });
    expect(msg.length).toBeLessThan(2000);
  });

  test("contains exactly 2 lines", () => {
    expect(formatScheduleMessage(base).split("\n").length).toBe(2);
  });
});
