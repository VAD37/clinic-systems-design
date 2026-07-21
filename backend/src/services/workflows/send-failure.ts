/**
 * send-failure.ts — Single place that decides what happens when a workflow send
 * throws: retry (transient) or terminal-fail (permanent), and records the Zalo
 * error code/category for the healthcheck to classify (e.g. -137 payment).
 *
 * Retryable = a ZaloApiError whose category is auth / rate_limit / server
 * (ZaloApiError.isRetryable), OR any non-Zalo throw (network error, a missing
 * token file surfaced as ENOENT-before-typing, an unexpected bug) — those are
 * treated as infra/transient and retried up to config.zalo.sendMaxAttempts, after
 * which they become terminal so the failure surfaces (and the healthcheck alerts).
 *
 * Permanent (terminal on first failure) = payment (-137/-115), template (-1124),
 * delivery, permission, quota, client — retrying with the same params won't help.
 */

import { ZaloApiError } from "../../shared/zalo/errors";
import { config } from "../../shared/config";
import { logger } from "../../shared/logger";
import {
  markEventFailed,
  markEventForRetry,
  type SendFailureMeta,
  type WorkflowEventWithPatient,
} from "../../shared/db/workflows";

const SVC = "workflow:send-failure";

/** Injection seam so the decision logic is unit-testable without a DB. */
export interface FailureSinks {
  fail:  (eventId: string, error: string, meta: SendFailureMeta) => Promise<void>;
  retry: (eventId: string, error: string, attempt: number, meta: SendFailureMeta) => Promise<void>;
}

const DEFAULT_SINKS: FailureSinks = { fail: markEventFailed, retry: markEventForRetry };

/** Read the prior attempt count off the event payload (0 when absent/malformed). */
function readAttempts(payload: unknown): number {
  if (typeof payload !== "object" || payload === null) return 0;
  const v = (payload as Record<string, unknown>)["attempts"];
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Persist a send failure, retrying transient errors and terminal-failing the rest.
 * Never throws — mirrors the handler contract.
 */
export async function recordSendFailure(
  event: WorkflowEventWithPatient,
  err: unknown,
  sinks: FailureSinks = DEFAULT_SINKS,
): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  const zerr = err instanceof ZaloApiError ? err : null;
  const meta: SendFailureMeta = zerr ? { code: zerr.code, category: zerr.category } : {};
  // A ZaloApiError is retryable only when its category says so; anything that isn't
  // a ZaloApiError reached us as an infra/network failure — treat as transient.
  const retryable = zerr ? zerr.isRetryable : true;

  const nextAttempt = readAttempts(event.payload) + 1;
  const maxAttempts = config.zalo.sendMaxAttempts;

  try {
    if (retryable && nextAttempt < maxAttempts) {
      await sinks.retry(event.id, message, nextAttempt, meta);
      logger.warn(
        SVC,
        `${event.id} transient send failure — will retry (attempt ${nextAttempt}/${maxAttempts}): ${message}`,
      );
      return;
    }
    await sinks.fail(event.id, message, meta);
    logger.error(
      SVC,
      `${event.id} send failed (terminal${retryable ? `, gave up after ${nextAttempt} attempts` : ""}): ${message}`,
    );
  } catch (writeErr) {
    // Recording the outcome must never throw past the handler.
    logger.error(SVC, `${event.id} failed to persist send-failure outcome`, { err: String(writeErr) });
  }
}
