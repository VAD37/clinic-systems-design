import { logger } from "./logger";

export interface RunResult {
  ok: boolean;
  durationMs: number;
  error?: string;
}

/**
 * Wraps a service function in try/catch with logging.
 * Safe to call from the Zalo webhook — never throws.
 */
export async function runService(
  name: string,
  fn: () => Promise<void>,
): Promise<RunResult> {
  const start = Date.now();
  logger.info(name, "started");

  try {
    await fn();
    const durationMs = Date.now() - start;
    logger.info(name, "completed", { durationMs });
    return { ok: true, durationMs };
  } catch (err) {
    const durationMs = Date.now() - start;
    const error = err instanceof Error ? err.message : String(err);
    logger.error(name, "failed", { error, durationMs });
    return { ok: false, durationMs, error };
  }
}
