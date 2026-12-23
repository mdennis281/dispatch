/**
 * The `dispatch-ssh` tools — see the app's SSH keys and ask to use one.
 *
 * Neither tool returns key material: a grant makes the key usable through the
 * chat's SSH_AUTH_SOCK (services/ssh-keys/agent.ts), which signs and never
 * exports. The tool text leans hard on "just run ssh" because the failure mode
 * this exists to prevent is an agent that, granted a key, goes hunting for a
 * file to pass to `-i`.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { SSH_KEY_REASON_MAX, type SshGrantScope, type SshKeySummary } from "@dispatch/shared";
import { textResult } from "./tool-result.js";
import { combinedSignal, extraSignal, type ManagerToolDefinition } from "./manager-mcp.js";

export type SshKeyAccess = SshGrantScope | "none";

export interface ManagerSshKeyListing {
  keys: Array<SshKeySummary & { access: SshKeyAccess }>;
  /** Where this chat's agent listens. Null when it could not be started. */
  agent: { authSock: string; pipe?: string } | null;
}

export type ManagerSshKeyRequestResult =
  | { status: "granted"; scope: SshGrantScope; key: SshKeySummary; already: boolean }
  | { status: "denied"; key: SshKeySummary; message?: string }
  | { status: "unavailable"; message: string };

/** The SSH key surface bound to ONE chat (omitted → no ssh tools). */
export interface ManagerMcpSsh {
  list(): Promise<ManagerSshKeyListing>;
  request(input: { key: string; reason: string }, signal?: AbortSignal): Promise<ManagerSshKeyRequestResult>;
}

const ACCESS_TEXT: Record<SshKeyAccess, string> = {
  project: "GRANTED (this project)",
  chat: "GRANTED (this chat)",
  none: "not granted — ssh_key_request it",
};

function usageText(agent: ManagerSshKeyListing["agent"]): string {
  if (!agent) return "This chat's SSH agent is not running, so granted keys can't be used from its shells right now.";
  return (
    "Granted keys are served by Dispatch's ssh-agent through SSH_AUTH_SOCK, already set in this chat's shells " +
    "(Bash, PowerShell and `terminal`). Just run `ssh`, `scp`, `sftp`, `git` or `rsync` — no `-i`, no key file: " +
    "there isn't one, and you can't read the private key, only use it." +
    (agent.pipe
      ? ` Git Bash's ssh (what git uses) reads SSH_AUTH_SOCK directly. Windows' own ssh.exe ` +
        `(C:\\Windows\\System32\\OpenSSH) needs \`-o IdentityAgent=${agent.pipe}\` — in PowerShell ` +
        `\`ssh -o IdentityAgent=$env:DISPATCH_SSH_AGENT_PIPE user@host\`. Keep the forward slashes: ssh.exe reads a ` +
        `backslashed pipe path in -o as "No such file".`
      : "") +
    " Sub-apps (run_subapp) get the PROJECT's grants on their own SSH_AUTH_SOCK — a chat-only grant never " +
    "reaches them, so a sub-app that needs a key needs it granted for the project." +
    " To let a host accept a key, put its public key line in that host's ~/.ssh/authorized_keys."
  );
}

const requestShape = {
  key: z.string().min(1).describe("The key's name, id or SHA256 fingerprint, from ssh_key_list."),
  reason: z
    .string()
    .min(1)
    .max(SSH_KEY_REASON_MAX)
    .describe("One sentence the human reads on the card: which host, and what you need to do there."),
};

export function createSshKeyTools(ctx: { ssh?: ManagerMcpSsh; signal?: AbortSignal }) {
  const unavailable = () => textResult("SSH keys aren't available in this session.", true);

  const sshKeyList: ManagerToolDefinition<Record<string, never>> = {
    name: "ssh_key_list",
    description:
      "List the SSH keys stored in Dispatch (name, type, fingerprint, public key) and whether THIS chat may use " +
      "each. Keys are app-level, shared across projects; a chat uses one only after the human grants it via " +
      "ssh_key_request. Check here before asking the human for a key or generating one yourself.",
    inputSchema: {},
    handler: async () => {
      const ssh = ctx.ssh;
      if (!ssh) return unavailable();
      const { keys, agent } = await ssh.list();
      const lines = keys.map(
        (k) => `- ${k.name} (${k.type}, ${k.fingerprint}) — ${ACCESS_TEXT[k.access]}\n  ${k.publicKey}`,
      );
      return textResult(
        `${lines.length ? lines.join("\n") : "No SSH keys are stored. The human adds them in Settings → SSH keys."}\n\n` +
          usageText(agent),
      );
    },
  };

  const sshKeyRequest: ManagerToolDefinition<typeof requestShape> = {
    name: "ssh_key_request",
    description:
      "Ask the human to let this chat use one of Dispatch's SSH keys, and wait for the card. They choose: this " +
      "chat only, this whole project — its chats and its sub-apps — until revoked in Settings, or deny. Once " +
      "granted the key works " +
      "immediately in your shells through SSH_AUTH_SOCK — no restart, no key file. Returns at once if the key " +
      "is already granted.",
    inputSchema: requestShape,
    handler: async ({ key, reason }, extra): Promise<CallToolResult> => {
      const ssh = ctx.ssh;
      if (!ssh) return unavailable();
      const result = await ssh.request({ key, reason }, combinedSignal(extraSignal(extra), ctx.signal));
      if (result.status === "unavailable") return textResult(result.message, true);
      if (result.status === "denied") {
        return textResult(
          `The human denied access to "${result.key.name}"${result.message ? `: ${result.message}` : "."} ` +
            "Don't look for another way to that key — carry on without it or say what's blocked.",
        );
      }
      const { agent } = await ssh.list();
      return textResult(
        `${result.already ? "Already granted" : "Granted"}: "${result.key.name}" (${result.key.fingerprint}) for ` +
          `${result.scope === "project" ? "every chat in this project" : "this chat"}.\n` +
          `Public key: ${result.key.publicKey}\n\n${usageText(agent)}`,
      );
    },
  };

  return { sshKeyList, sshKeyRequest };
}
