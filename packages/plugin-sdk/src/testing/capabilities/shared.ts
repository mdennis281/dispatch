/** `ctx.shared`: values and locks in a {@link TestSharedStore}, which two contexts can share. */
import type { PluginInstance } from "@dispatch/shared";
import { PLUGIN_SHARED_LIMITS } from "@dispatch/shared";
import type { PluginContext } from "../../index.js";
import { TEST_INSTANCE, type TestSharedStore, createTestSharedStore } from "../instances.js";
import type { TestContextOptions } from "../options.js";

export function fakeShared(opts: TestContextOptions, id: string): NonNullable<PluginContext["shared"]> {
  const store: TestSharedStore = opts.sharedStore ?? createTestSharedStore();
  const L = PLUGIN_SHARED_LIMITS;
  const me = opts.instance === null ? undefined : { ...TEST_INSTANCE, ...opts.instance };
  const k = (key: string) => {
    if (typeof key !== "string" || !key || key.length > L.keyLength) throw new Error(`shared: a key is a string of 1–${L.keyLength} characters`);
    return `${id}\u0000${key}`;
  };
  const ln = (name: string) => {
    if (typeof name !== "string" || !name || name.length > L.lockNameLength) {
      throw new Error(`shared: a lock name is a string of 1–${L.lockNameLength} characters`);
    }
    return `${id}\u0000${name}`;
  };
  const copy = (v: unknown) => {
    const json = JSON.stringify(v);
    if (json === undefined) throw new Error("shared: the value has no JSON form");
    if (json.length > L.valueBytes) throw new Error(`shared: the value is over ${L.valueBytes} bytes as JSON`);
    return JSON.parse(json) as unknown;
  };
  const write = (key: string, value: unknown): number => {
    // As on the host: one counter per plugin, so a key deleted and created
    // again never gets back a version a reader may still hold.
    const version = (store.seq.get(id) ?? 0) + 1;
    store.seq.set(id, version);
    store.values.set(key, { value: copy(value), version, updatedAt: store.now(), ...(me ? { updatedBy: me.id } : {}) });
    return version;
  };
  const ttlOf = (t: number | undefined) => {
    const ttl = t ?? L.defaultTtlMs;
    if (!Number.isFinite(ttl) || ttl < L.minTtlMs || ttl > L.maxTtlMs) throw new Error(`shared: ttlMs must be between ${L.minTtlMs} and ${L.maxTtlMs}`);
    return ttl;
  };

  return {
    get: async (key) => {
      const e = store.values.get(k(key));
      return (e ? copy(e.value) : undefined) as never;
    },
    entry: async (key) => {
      const e = store.values.get(k(key));
      return e ? ({ ...e, value: copy(e.value) } as never) : undefined;
    },
    set: async (key, value) => {
      const kk = k(key);
      if (value === undefined) {
        store.values.delete(kk);
        return 0;
      }
      return write(kk, value);
    },
    compareAndSet: async (key, expected, value) => {
      const kk = k(key);
      const cur = store.values.get(kk);
      if ((cur?.version ?? null) !== expected) return { ok: false, ...(cur ? { current: { ...cur, value: copy(cur.value) } } : {}) };
      if (value === undefined) {
        store.values.delete(kk);
        return { ok: true, version: 0 };
      }
      return { ok: true, version: write(kk, value) };
    },
    delete: async (key) => store.values.delete(k(key)),
    list: async (prefix = "") =>
      [...store.values.keys()]
        .filter((key) => key.startsWith(`${id}\u0000${prefix}`))
        .map((key) => key.slice(id.length + 1))
        .sort(),
    lock: async (name, o = {}) => {
      const key = ln(name);
      const ttl = ttlOf(o.ttlMs);
      const deadline = store.now() + (o.waitMs ?? 0);
      for (;;) {
        if (o.signal?.aborted) return undefined;
        const held = store.locks.get(key);
        if (!held || held.expiresAt <= store.now()) {
          const row = {
            token: `${Math.random()}`,
            ...(me ? { instanceId: me.id, role: me.role } : {}),
            acquiredAt: store.now(),
            expiresAt: store.now() + ttl,
          };
          store.locks.set(key, row);
          let lost = false;
          let released = false;
          const lease = {
            name,
            acquiredAt: row.acquiredAt,
            get expiresAt() {
              return row.expiresAt;
            },
            get lost() {
              return lost;
            },
            renew: async (ms?: number) => {
              const cur = store.locks.get(key);
              if (released || lost || cur !== row || row.expiresAt <= store.now()) {
                if (!released && !lost) {
                  lost = true;
                  o.onLost?.();
                }
                return false;
              }
              row.expiresAt = store.now() + ttlOf(ms ?? ttl);
              return true;
            },
            release: async () => {
              if (released) return;
              released = true;
              if (store.locks.get(key) === row) store.locks.delete(key);
            },
          };
          return lease;
        }
        if (store.now() >= deadline) return undefined;
        // No real clock to wait on: a test moves `now` or releases the
        // holder between polls.
        await new Promise((r) => setTimeout(r, 5));
      }
    },
    holder: async (name) => {
      const held = store.locks.get(ln(name));
      if (!held || held.expiresAt <= store.now()) return undefined;
      return {
        ...(held.instanceId ? { instanceId: held.instanceId } : {}),
        ...(held.role ? { role: held.role as PluginInstance["role"] } : {}),
        mine: !!me && held.instanceId === me.id,
        acquiredAt: held.acquiredAt,
        expiresAt: held.expiresAt,
      };
    },
  };
}
