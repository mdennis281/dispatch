/** Waiting for plugin code, which may never come back. */

/** What {@link withBudget} rejects with on a timeout — so a caller can tell "too slow" from "threw". */
export class BudgetExceeded extends Error {}

/** Await `p` for at most `ms`; a timeout rejects with a message naming the budget. */
export function withBudget<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BudgetExceeded(`${what} did not finish within ${ms / 1000}s`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
