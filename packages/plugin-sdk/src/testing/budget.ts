/**
 * The deadline the host puts on a lifecycle hook.
 */

/** Run `fn` the way the host runs a lifecycle hook: a deadline, a signal that aborts at it, and a race. */
export async function withHostBudget(
  budgetMs: number,
  fn: (deadline: number, signal: AbortSignal) => unknown,
): Promise<{ overran: boolean; error?: unknown; elapsedMs: number }> {
  const ac = new AbortController();
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const overrun = new Promise<"overran">((resolve) => {
    timer = setTimeout(() => {
      ac.abort(new Error(`budget of ${budgetMs}ms exceeded`));
      resolve("overran");
    }, budgetMs);
  });
  try {
    const won = await Promise.race([Promise.resolve().then(() => fn(started + budgetMs, ac.signal)), overrun]);
    return { overran: won === "overran", elapsedMs: Date.now() - started };
  } catch (error) {
    return { overran: false, error, elapsedMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}
