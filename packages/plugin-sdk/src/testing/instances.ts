/**
 * Which Dispatch instance the plugin runs in, and the `ctx.shared` store that
 * two instances on one machine have in common.
 */
import type { PluginInstance } from "@dispatch/shared";

/**
 * An in-memory stand-in for the config root's `ctx.shared` database: versioned
 * values and leased locks, keyed by plugin id like the real one. Share one
 * between two `createTestContext` calls to test what two instances do.
 * `now` is read for every lease decision, so a test can move time.
 */
export interface TestSharedStore {
  values: Map<string, { value: unknown; version: number; updatedAt: number; updatedBy?: string }>;
  locks: Map<string, { token: string; instanceId?: string; role?: string; acquiredAt: number; expiresAt: number }>;
  /** Each plugin's write counter — versions are never reused, as on the host. */
  seq: Map<string, number>;
  now: () => number;
}

export function createTestSharedStore(opts: { now?: () => number } = {}): TestSharedStore {
  return { values: new Map(), locks: new Map(), seq: new Map(), now: opts.now ?? (() => Date.now()) };
}

/** The default `ctx.instance`: a test, in nobody's data dir. */
export const TEST_INSTANCE: PluginInstance = Object.freeze({
  id: "test-instance",
  role: "other",
  dataDirFingerprint: "test-data-dir",
});
