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
