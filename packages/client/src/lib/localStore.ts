/**
 * The origin's `localStorage`, or `null` where there isn't a usable one.
 *
 * Every remembered preference (layout tab, last project, composer drafts,
 * notification prefs…) reads through this rather than touching the global,
 * because the global is not safe to touch: under a blocking cookie policy the
 * GETTER itself throws a SecurityError, and in the node test environment it
 * doesn't exist at all. Twelve modules each carried a private copy of this
 * guard before it lived here.
 *
 * Read `globalThis` on every call, never cache the result: tests stub the
 * global per case, and a cached reference would outlive the stub.
 */
export function localStore(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // blocked by cookie policy
  }
}
