import { describe, test, expect, vi } from "vitest";
import { runCrawlerGuarded } from "../../../src/services/scheduler/crawler-guard";

const hangForever = () => new Promise<void>(() => {});

describe("runCrawlerGuarded", () => {
  test("closes the browser after a successful job", async () => {
    const closeBrowser = vi.fn(() => Promise.resolve());
    await runCrawlerGuarded("job", async () => {}, {
      timeoutMs: 1000,
      closeTimeoutMs: 1000,
      closeBrowser,
      onCloseError: () => {},
    });
    expect(closeBrowser).toHaveBeenCalledTimes(1);
  });

  // The regression: a hung job must still release resources. Before the fix the
  // job promise never settled, so the lock-release finally never ran.
  test("rejects on a hung job AND still closes the browser", async () => {
    const closeBrowser = vi.fn(() => Promise.resolve());
    await expect(
      runCrawlerGuarded("stuck", hangForever, {
        timeoutMs: 20,
        closeTimeoutMs: 1000,
        closeBrowser,
        onCloseError: () => {},
      }),
    ).rejects.toThrow("stuck timed out after 20ms");
    expect(closeBrowser).toHaveBeenCalledTimes(1);
  });

  test("propagates the job's own error and still closes the browser", async () => {
    const closeBrowser = vi.fn(() => Promise.resolve());
    await expect(
      runCrawlerGuarded(
        "err",
        async () => {
          throw new Error("boom");
        },
        { timeoutMs: 1000, closeTimeoutMs: 1000, closeBrowser, onCloseError: () => {} },
      ),
    ).rejects.toThrow("boom");
    expect(closeBrowser).toHaveBeenCalledTimes(1);
  });

  // A wedged Chromium can make closeBrowser() itself hang — that must not wedge
  // the guard. It is bounded and surfaced via onCloseError; the guard settles.
  test("a hung closeBrowser is bounded and reported, not propagated", async () => {
    const onCloseError = vi.fn();
    await runCrawlerGuarded("job", async () => {}, {
      timeoutMs: 1000,
      closeTimeoutMs: 20,
      closeBrowser: hangForever,
      onCloseError,
    });
    expect(onCloseError).toHaveBeenCalledTimes(1);
  });
});
