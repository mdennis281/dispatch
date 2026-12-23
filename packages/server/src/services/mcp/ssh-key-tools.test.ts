/**
 * What `ssh_key_list` tells the agent about using its keys. The Windows
 * OpenSSH line is a command the agent will paste, so it is asserted as such.
 */
import { describe, expect, it } from "vitest";
import { createSshKeyTools, type ManagerMcpSsh } from "./ssh-key-tools.js";

const textOf = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((c) => c.text ?? "").join("");

function listWith(agent: { authSock: string; pipe?: string } | null) {
  const ssh: ManagerMcpSsh = {
    list: async () => ({ keys: [], agent }),
    request: async () => ({ status: "unavailable", message: "n/a" }),
    create: async () => ({ status: "unavailable", message: "n/a" }),
  };
  return createSshKeyTools({ ssh }).sshKeyList.handler({} as never, {} as never);
}

describe("ssh_key_list usage text", () => {
  it("gives ssh.exe a forward-slash IdentityAgent, and the PowerShell spelling of the env var", async () => {
    const text = textOf(await listWith({ authSock: "C:/data/run/agent.sock", pipe: "//./pipe/dispatch-ssh-agent-ab12" }));
    expect(text).toContain("-o IdentityAgent=//./pipe/dispatch-ssh-agent-ab12");
    expect(text).toContain("ssh -o IdentityAgent=$env:DISPATCH_SSH_AGENT_PIPE user@host");
    // Never a backslashed pipe: ssh.exe reads that as "No such file".
    expect(text).not.toMatch(/IdentityAgent=\\/);
  });

  it("says nothing about ssh.exe where there is no pipe", async () => {
    const text = textOf(await listWith({ authSock: "/tmp/dsa-x/agent.sock" }));
    expect(text).not.toContain("IdentityAgent");
    expect(text).toContain("SSH_AUTH_SOCK");
  });
});

describe("ssh_key_create", () => {
  const key = {
    id: "k1",
    name: "box",
    type: "ssh-ed25519" as const,
    fingerprint: "SHA256:abc",
    publicKey: "ssh-ed25519 AAAAC3Nz dispatch:box",
    source: "generated" as const,
    createdAt: 0,
  };
  const run = (create: ManagerMcpSsh["create"]) =>
    createSshKeyTools({
      ssh: { list: async () => ({ keys: [], agent: null }), request: async () => ({ status: "unavailable", message: "n/a" }), create },
    }).sshKeyCreate.handler({ name: "box", comment: undefined, reason: "r" }, {} as never);

  it("hands back the authorized_keys line once created", async () => {
    const text = textOf(await run(async () => ({ status: "created", scope: "chat", key })));
    expect(text).toContain("authorized_keys");
    expect(text).toContain(key.publicKey);
    expect(text).toContain("this chat");
  });

  it("tells the agent nothing was made, and not to make its own, when declined", async () => {
    const text = textOf(await run(async () => ({ status: "denied" })));
    expect(text).toContain("No key was made");
    expect(text).toContain("Don't generate one yourself");
  });
});
