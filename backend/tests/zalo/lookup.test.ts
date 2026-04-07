/**
 * Live Zalo UUID lookup test — checks if a phone number is connected to the OA.
 *
 * ⚠ Hits real Zalo OA API. Run explicitly:
 *   cd backend && npm run test:zalo
 */

import { describe, test, expect } from "vitest";
import { lookupByPhone } from "../../src/shared/zalo/contacts";

describe("Zalo UUID lookup", () => {
  test("lookupByPhone for 84900000000 returns UUID or null", async () => {
    const uuid = await lookupByPhone("84900000000");
    console.log(`  lookupByPhone("84900000000") → ${uuid ?? "null (not following OA)"}`);
    expect(typeof uuid === "string" || uuid === null).toBe(true);
  });

  test("lookupByPhone for unknown number returns null", async () => {
    const uuid = await lookupByPhone("84999999999");
    expect(uuid).toBeNull();
  });
});
