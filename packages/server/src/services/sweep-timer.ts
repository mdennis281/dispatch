import { logger } from "../log.js";

const sweepLog = logger("sweep");

/**
 * The real timer pair behind the background poll loops: the issue watcher, the
 * schedule runner and the PR review watcher. Each takes `setTimer`/`clearTimer`
 * as options so its tests can drive ticks by hand, and falls back to these.
 *
 * Unref'd because a background sweep must never hold the process open on its
 * own: shutdown would then wait out a tick nobody is going to act on.
 */
export function setSweepTimer(fn: () => void, ms: number): unknown {
  const t = setInterval(fn, ms);
  t.unref?.();
  return t;
}

export function clearSweepTimer(handle: unknown): void {
  clearInterval(handle as ReturnType<typeof setInterval>);
}

/** How long shutdown waits for a sweep already in flight. */
export const DRAIN_MAX_MS = 5_000;

/**
 * Let work in flight finish, for a bounded time. Never rejects.
 *
 * A watcher's `drain()` runs inside shutdown's 20 s grace window, ahead of
 * everything that saves state. Its sweep can be waiting on a `gh` that has a
 * whole minute before its deadline, and one of those used to spend the window
 * for every step behind it.
 */
export async function drainWithin(
  work: Promise<unknown> | undefined,
  /** Names the sweep in the log line. */
  label: string,
  maxMs = DRAIN_MAX_MS,
): Promise<void> {
  if (!work) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<true>((r) => { timer = setTimeout(() => r(true), maxMs); });
  const done = work.then(() => false, () => false);
  if (await Promise.race([done, late])) {
    sweepLog.warn("sweep still in flight at shutdown; not waiting for it", { sweep: label, maxMs });
  }
  clearTimeout(timer);
}

/**
 * A sweep that runs once after `firstMs`, then every `everyMs` from start — the
 * plugin update watcher and the catalog refresher, which both hold their first
 * fetch back past boot. A rejected run is logged and swallowed: the next tick is
 * its retry, and an unhandled rejection from a background timer would take the
 * server down.
 * Returns the cancel.
 */
export function startDelayedSweep(
  run: () => Promise<unknown>,
  firstMs: number,
  everyMs: number,
  /** Names the sweep in the log line its failure writes. */
  label = "delayed sweep",
): () => void {
  const tick = () => void run().catch(sweepLog.swallow("background sweep failed", { sweep: label }));
  const first = setTimeout(tick, firstMs);
  first.unref?.();
  const every = setSweepTimer(tick, everyMs);
  return () => {
    clearTimeout(first);
    clearSweepTimer(every);
  };
}
