/**
 * Unit tests for recordSendFailure — the retry-vs-terminal decision for workflow
 * send failures. Uses injected sinks so no DB is touched.
 *
 * Run: npx vitest run --project=unit tests/unit/workflows/send-failure.test.ts
 */

import { describe, test, expect, vi } from "vitest";
import { recordSendFailure, type FailureSinks } from "../../../src/services/workflows/send-failure";
import { ZaloApiError } from "../../../src/shared/zalo/errors";
import { config } from "../../../src/shared/config";
import type { WorkflowEventWithPatient } from "../../../src/shared/db/workflows";

const MAX = config.zalo.sendMaxAttempts;

function makeSinks(): FailureSinks & {
  fail: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
} {
  return {
    fail: vi.fn(async () => {}),
    retry: vi.fn(async () => {}),
  };
}

function evt(payload: Record<string, unknown> = {}): WorkflowEventWithPatient {
  // recordSendFailure only reads .id and .payload.
  return { id: "evt-x", payload } as unknown as WorkflowEventWithPatient;
}

describe("recordSendFailure — permanent errors terminal-fail", () => {
  test("a -137 payment error fails terminally and records code + category", async () => {
    const sinks = makeSinks();
    await recordSendFailure(evt(), new ZaloApiError(-137, "ZBS charge failure", "zbs"), sinks);

    expect(sinks.retry).not.toHaveBeenCalled();
    expect(sinks.fail).toHaveBeenCalledTimes(1);
    const [id, , meta] = sinks.fail.mock.calls[0];
    expect(id).toBe("evt-x");
    expect(meta).toEqual({ code: -137, category: "payment" });
  });

  test("a -1124 template error fails terminally (retrying same params won't help)", async () => {
    const sinks = makeSinks();
    await recordSendFailure(evt(), new ZaloApiError(-1124, "Parameter has invalid format", "zbs"), sinks);

    expect(sinks.retry).not.toHaveBeenCalled();
    expect(sinks.fail).toHaveBeenCalledTimes(1);
    expect(sinks.fail.mock.calls[0][2]).toEqual({ code: -1124, category: "template" });
  });
});

describe("recordSendFailure — transient errors retry", () => {
  test("a missing-token-file (retryable auth) error is retried, attempt 1", async () => {
    const sinks = makeSinks();
    await recordSendFailure(evt(), new ZaloApiError(-216, "token file missing", "oa"), sinks);

    expect(sinks.fail).not.toHaveBeenCalled();
    expect(sinks.retry).toHaveBeenCalledTimes(1);
    const [, , attempt, meta] = sinks.retry.mock.calls[0];
    expect(attempt).toBe(1);
    expect(meta).toEqual({ code: -216, category: "auth" });
  });

  test("a non-Zalo (network) error is treated as transient and retried", async () => {
    const sinks = makeSinks();
    await recordSendFailure(evt(), new Error("fetch failed: ECONNRESET"), sinks);

    expect(sinks.fail).not.toHaveBeenCalled();
    expect(sinks.retry).toHaveBeenCalledTimes(1);
    expect(sinks.retry.mock.calls[0][3]).toEqual({}); // no code/category for non-Zalo
  });

  test("increments the attempt count from the event payload", async () => {
    const sinks = makeSinks();
    await recordSendFailure(evt({ attempts: 2 }), new Error("blip"), sinks);
    expect(sinks.retry.mock.calls[0][2]).toBe(3);
  });
});

describe("recordSendFailure — attempt cap", () => {
  test("gives up (terminal-fails) once attempts reach the cap", async () => {
    const sinks = makeSinks();
    // attempts = MAX-1 → nextAttempt = MAX → not < MAX → terminal
    await recordSendFailure(evt({ attempts: MAX - 1 }), new Error("still failing"), sinks);

    expect(sinks.retry).not.toHaveBeenCalled();
    expect(sinks.fail).toHaveBeenCalledTimes(1);
  });

  test("still retries one attempt below the cap", async () => {
    const sinks = makeSinks();
    await recordSendFailure(evt({ attempts: MAX - 2 }), new Error("failing"), sinks);

    expect(sinks.fail).not.toHaveBeenCalled();
    expect(sinks.retry).toHaveBeenCalledTimes(1);
    expect(sinks.retry.mock.calls[0][2]).toBe(MAX - 1);
  });
});
