/** `ctx.secrets`: the global store, seen through the manifest's `secrets:` list. */
import type { PluginCapability } from "@dispatch/shared";
import { SECRET_NAME_RE, SECRET_VALUE_MAX, pluginSecretAllowed } from "@dispatch/shared";
import type { PluginContext } from "../../index.js";
import type { TestContextOptions } from "../options.js";

export function fakeSecrets(opts: TestContextOptions, has: (c: PluginCapability) => boolean) {
  const secrets = new Map<string, string>(Object.entries(opts.secrets ?? {}));

  const covered = (name: string) => !opts.manifestSecrets || pluginSecretAllowed(opts.manifestSecrets, name);
  const s: NonNullable<PluginContext["secrets"]> = {
    get: async (name) => (covered(name) ? secrets.get(name) : undefined),
    list: async () => [...secrets.keys()].filter(covered).sort(),
  };
  if (has("secrets:write")) {
    // The host's refusals, word for word where it matters: a test that
    // passes here must not be one that throws on the real store.
    const writable = (name: string) => {
      if (!SECRET_NAME_RE.test(name)) throw new Error(`"${name}" is not a valid secret name`);
      if (!covered(name)) throw new Error(`secret "${name}" is not listed under secrets: in plugin.yaml`);
    };
    s.set = async (name, value) => {
      writable(name);
      if (typeof value !== "string" || !value) throw new Error(`secret "${name}" needs a non-empty string value — use delete() to remove it`);
      if (value.length > SECRET_VALUE_MAX) throw new Error(`secret "${name}" is over ${SECRET_VALUE_MAX / 1024} KiB`);
      secrets.set(name, value);
    };
    s.delete = async (name) => {
      writable(name);
      return secrets.delete(name);
    };
  }

  return { api: s, store: secrets };
}
