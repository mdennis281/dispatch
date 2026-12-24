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
