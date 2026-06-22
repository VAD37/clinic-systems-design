/**
 * shared/timeout.ts — Wall-clock timeout wrapper for async operations.
 *
 * `withTimeout` races a function against a timer. If the function does not
 * settle within `ms`, the returned promise REJECTS with a labelled timeout
 * error so the caller's catch/finally runs (releasing locks, closing browsers,
 * etc.). The underlying operation is NOT cancelled — JS has no cancellation —
 * so callers must also tear down whatever the operation left wedged (e.g. force
 * `closeBrowser()`), and rely on a process-level backstop for the pathological
 * case where even teardown hangs.
 *
 * Motivation: a hung Playwright call (no implicit timeout on `locator.count()`)
 * once pinned the in-memory crawler lock for 33 days because the job promise
 * never settled. This guarantees a job promise always settles within `ms`.
 */
export async function withTimeout<T>(
  label: string,
  ms: number,
  fn: () => Promise<T>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms}ms`)),
      ms,
    );
  });

  try {
    return await Promise.race([fn(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
