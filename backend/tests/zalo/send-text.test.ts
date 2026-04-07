/**
 * Live Zalo sendText test — sends a real message to a known user.
 *
 * ⚠ Hits real Zalo OA API. May cost money for ZBS. Run explicitly:
 *   cd backend && npm run test:zalo
 */

import { describe, test, expect } from "vitest";
import { lookupByPhone } from "../../src/shared/zalo/contacts";
import { sendText } from "../../src/shared/zalo/send";

describe("Zalo sendText", () => {
  test("sends test message to 84900000000 if UUID found", async () => {
    const uuid = await lookupByPhone("84900000000");
    if (!uuid) {
      console.log("  SKIP: user 84900000000 not following OA — cannot sendText");
      return;
    }

    console.log(`  UUID found: ${uuid}`);
    const msgId = await sendText(uuid, "[Test] Xin chào từ clinic backend 🏥");
    expect(msgId).toBeTruthy();
    console.log(`  ✓ Message sent, msg_id=${msgId}`);
  });
});
