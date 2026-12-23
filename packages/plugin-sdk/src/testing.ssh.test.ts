/**
 * `ctx.ssh` in the fake: granted keys, an agent endpoint the test chooses,
 * the host's refusal of an ungranted key, and grants/revokes that fire
 * `onChange` — what remote-host and proxmox-terminal need to test against
 * with no server.
 */
import { describe, it, expect } from "vitest";
import type { PluginSshKey } from "@dispatch/shared";
import { createTestContext } from "./testing.js";

const MAC: PluginSshKey = { id: "k1", name: "cvx-mac", type: "ssh-ed25519", fingerprint: "SHA256:abc", publicKey: "ssh-ed25519 AAAA cvx-mac" };
const PVE: PluginSshKey = { id: "k2", name: "proxmox", type: "ssh-ed25519", fingerprint: "SHA256:def", publicKey: "ssh-ed25519 BBBB proxmox" };

describe("createTestContext ssh", () => {
  it("is absent without the capability", () => {
    expect(createTestContext({ capabilities: ["kv"] }).ctx.ssh).toBeUndefined();
  });

  it("lists the granted keys and hands out the endpoint the test chose", async () => {
    const t = createTestContext({ capabilities: ["ssh"], sshKeys: [PVE, MAC], sshAgent: (k) => `/tmp/agent-${k?.id ?? "all"}` });
    expect((await t.ctx.ssh!.keys()).map((k) => k.name)).toEqual(["cvx-mac", "proxmox"]);
    expect(await t.ctx.ssh!.agent()).toBe("/tmp/agent-all");
    expect(await t.ctx.ssh!.agent({ key: "CVX-Mac" })).toBe("/tmp/agent-k1");
    expect(await t.ctx.ssh!.agent({ key: "abc" })).toBe("/tmp/agent-k1");
    await expect(t.ctx.ssh!.agent({ key: "nope" })).rejects.toThrow(/Settings → SSH keys/);
    expect(t.ssh.agentCalls).toEqual([{}, { key: "CVX-Mac" }, { key: "abc" }, { key: "nope" }]);
  });

  it("fires onChange as the owner grants and revokes", async () => {
    const t = createTestContext({ capabilities: ["ssh"] });
    const seen: string[][] = [];
    t.ctx.ssh!.onChange((keys) => seen.push(keys.map((k) => k.name)));
    t.ssh.grant(MAC);
    t.ssh.grant(MAC); // already granted: nothing changes
    t.ssh.revoke("k1");
    expect(seen).toEqual([["cvx-mac"], []]);
    expect(await t.ctx.ssh!.keys()).toEqual([]);
  });
});
