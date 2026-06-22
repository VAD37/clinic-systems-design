import { describe, test, expect } from "vitest";
import { withTimeout } from "../../../src/shared/timeout";

describe("withTimeout", () => {
  test("resolves with fn's value when it settles before the timeout", async () => {
    const result = await withTimeout("fast-op", 1000, async () => 42);
    expect(result).toBe(42);
  });

  test("rejects with a labelled timeout error when fn never settles", async () => {
    const neverSettles = () => new Promise<never>(() => {});
    await expect(withTimeout("stuck-op", 20, neverSettles)).rejects.toThrow(
      "stuck-op timed out after 20ms",
    );
  });

  test("propagates fn's own rejection when it fails before the timeout", async () => {
    const failing = async () => {
      throw new Error("boom");
    };
    await expect(withTimeout("err-op", 1000, failing)).rejects.toThrow("boom");
  });

  test("propagates a synchronous throw from fn as a rejection (not masked as a timeout)", async () => {
    const throwsSync = (): Promise<never> => {
      throw new Error("sync boom");
    };
    await expect(withTimeout("sync-op", 1000, throwsSync)).rejects.toThrow("sync boom");
  });
});
