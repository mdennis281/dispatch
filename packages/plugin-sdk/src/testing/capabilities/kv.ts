/** `ctx.kv`: a Map. */
import type { PluginContext } from "../../index.js";
import type { TestContextOptions } from "../options.js";

export function fakeKv(opts: TestContextOptions) {
  const kv = new Map<string, unknown>(Object.entries(opts.kv ?? {}));

  const api: NonNullable<PluginContext["kv"]> = {
    get: async <T = unknown>(key: string) => kv.get(key) as T | undefined,
    set: async (key, value) => {
      // Mirrors the host: `undefined` has no JSON form, so a set to nothing is a delete.
      if (value === undefined) kv.delete(key);
      else kv.set(key, JSON.parse(JSON.stringify(value)) as unknown);
    },
    delete: async (key) => {
      kv.delete(key);
    },
    list: async (prefix = "") => [...kv.keys()].filter((k) => k.startsWith(prefix)).sort(),
  };

  return { api, store: kv };
}
