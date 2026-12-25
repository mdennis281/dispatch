/**
 * `ctx.ssh` as a plugin receives it: gated by the capability (declared or
 * optional), bound to the MANIFEST's id, and closed when the plugin goes
 * down. The agent itself — what it lists and signs — is
 * services/ssh-keys/service.test.ts.
 */
import { describe, expect, it } from "vitest";
import { PluginManifestSchema } from "@dispatch/shared";
import { EventBus } from "../bus.js";
import type { PluginSshBinding, PluginSshHost } from "../services/ssh-keys/service.js";
import { buildPluginContext, newOwnedResources, type PluginContextDeps } from "./context.js";

function context(manifestFields: Record<string, unknown>) {
  const manifest = PluginManifestSchema.parse({
    id: "remote-host",
    name: "Remote hosts",
    version: "0.1.0",
    dispatch: ">=1",
    ...manifestFields,
  });
  const bound: string[] = [];
  let closed = 0;
  const ssh: PluginSshHost = {
    forPlugin: (pluginId): PluginSshBinding => {
      bound.push(pluginId);
      return {
        keys: async () => [{ id: "k1", name: "mac", type: "ssh-ed25519", fingerprint: "SHA256:x", publicKey: "ssh-ed25519 AAA mac" }],
        agent: async (opts) => `\\\\.\\pipe\\agent-${pluginId}-${opts?.key ?? "*"}`,
        onChange: () => () => {},
        close: async () => {
          closed++;
        },
      };
    },
    pluginRemoved: async () => [],
  };
  const deps: PluginContextDeps = {
    store: {} as never,
    bus: new EventBus(),
    secrets: {} as never,
    inspect: {} as never,
    memory: {} as never,
    attention: {} as never,
    messenger: {} as never,
    broker: { answerQuestion: () => true, declineQuestion: () => true },
    ssh,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    settings: () => ({}),
  };
  const owned = newOwnedResources();
  const ctx = buildPluginContext(manifest, "/plugins/remote-host", deps, owned);
  return { ctx, owned, bound, closed: () => closed };
}

describe("ctx.ssh", () => {
  it("is absent without the `ssh` capability, and never bound", () => {
    const { ctx, bound } = context({ capabilities: ["secrets"] });
    expect(ctx.ssh).toBeUndefined();
    expect(bound).toEqual([]);
  });

  it("is granted from optionalCapabilities too — how a plugin stays installable on an older host", async () => {
    const { ctx } = context({ optionalCapabilities: ["ssh"] });
    expect(ctx.ssh).toBeDefined();
    expect((await ctx.ssh!.keys()).map((k) => k.name)).toEqual(["mac"]);
  });

  it("is bound to the manifest's id, and closes its agents when the plugin goes down", async () => {
    const { ctx, owned, bound, closed } = context({ capabilities: ["ssh"] });
    expect(bound).toEqual(["remote-host"]);
    expect(await ctx.ssh!.agent({ key: "mac" })).toBe("\\\\.\\pipe\\agent-remote-host-mac");
    for (const off of owned.offs) off();
    await Promise.all(owned.settling);
    expect(closed()).toBe(1);
  });
});
