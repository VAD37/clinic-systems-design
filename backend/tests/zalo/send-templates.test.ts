/**
 * Live ZBS template send tests — hits the real Zalo ZBS API.
 *
 * ⚠ Costs money (paid per message). Run explicitly:
 *   cd backend && npm run test:zalo
 */

import { describe, test, expect } from "vitest";
import { sendExamConfirm, sendPostCheckup } from "../../src/shared/zalo/templates";

const TEST_PHONE = "0900000000";

describe("ZBS template send", () => {
  test("sendExamConfirm → 563442", async () => {
    const msgId = await sendExamConfirm(TEST_PHONE, {
      customer_name: "Nguyễn Văn A",
      id:            "DT260407001",
      doctor_name:   "BS. Nguyễn Thị B",
      next_date:     "14/04/2026",
    });
    expect(msgId).toBeTruthy();
    console.log(`  ✓ examConfirm sent, msg_id=${msgId}`);
  });

  test("sendPostCheckup → 563759", async () => {
    const msgId = await sendPostCheckup(TEST_PHONE, {
      customer_name: "Nguyễn Văn A",
      time_passed:   "1 tuần",
      doctor_name:   "BS. Nguyễn Thị B",
    });
    expect(msgId).toBeTruthy();
    console.log(`  ✓ postCheckup sent, msg_id=${msgId}`);
  });
});
