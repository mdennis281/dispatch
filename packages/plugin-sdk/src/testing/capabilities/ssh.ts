/** `ctx.ssh`: the granted keys, and the owner's Settings actions that change them. */
import type { PluginSshKey } from "@dispatch/shared";
import type { PluginContext } from "../../index.js";
import type { TestContext } from "../context.js";
import type { TestContextOptions } from "../options.js";

export function fakeSsh(opts: TestContextOptions) {
  const sshKeys: PluginSshKey[] = [...(opts.sshKeys ?? [])];
  const sshListeners = new Set<(keys: PluginSshKey[]) => void>();
  const sshAgentCalls: TestContext["ssh"]["agentCalls"] = [];
  const sshChanged = () => {
    const snapshot = [...sshKeys].sort((a, b) => a.name.localeCompare(b.name));
    for (const fn of sshListeners) fn(snapshot);
  };

  const api: NonNullable<PluginContext["ssh"]> = {
    keys: async () => [...sshKeys].sort((a, b) => a.name.localeCompare(b.name)),
    // Resolves a key the way the host does — id, fingerprint, then name —
    // and rejects one that isn't granted, so the plugin's error path runs.
    agent: async (o = {}) => {
      sshAgentCalls.push(o.key === undefined ? {} : { key: o.key });
      let key: PluginSshKey | undefined;
      if (o.key !== undefined) {
        const r = String(o.key).trim();
        key =
          sshKeys.find((k) => k.id === r) ??
          sshKeys.find((k) => k.fingerprint === r || k.fingerprint === `SHA256:${r}`) ??
          sshKeys.find((k) => k.name.toLowerCase() === r.toLowerCase());
        if (!key) throw new Error(`No SSH key "${o.key}" is granted to this plugin. The owner grants keys in Settings → SSH keys.`);
      }
      const a = opts.sshAgent;
      return typeof a === "function" ? a(key) : (a ?? `test-ssh-agent${key ? `:${key.id}` : ""}`);
    },
    onChange: (fn) => {
      sshListeners.add(fn);
      return () => sshListeners.delete(fn);
    },
  };

  const test: TestContext["ssh"] = {
    keys: sshKeys,
    grant: (key) => {
      if (sshKeys.some((k) => k.id === key.id)) return;
      sshKeys.push(key);
      sshChanged();
    },
    revoke: (keyId) => {
      const i = sshKeys.findIndex((k) => k.id === keyId);
      if (i < 0) return;
      sshKeys.splice(i, 1);
      sshChanged();
    },
    agentCalls: sshAgentCalls,
  };

  return { api, test };
}
