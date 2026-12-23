/**
 * The `dispatch-ssh` tools — see the app's SSH keys, ask to use one, or ask
 * for a new one.
 *
 * No tool returns private key material: a grant makes the key usable through the
 * chat's SSH_AUTH_SOCK (services/ssh-keys/agent.ts), which signs and never
 * exports. The tool text leans hard on "just run ssh" because the failure mode
 * this exists to prevent is an agent that, granted a key, goes hunting for a
 * file to pass to `-i`.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { SSH_KEY_REASON_MAX, SshKeyNameSchema, type SshGrantScope, type SshKeySummary } from "@dispatch/shared";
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

export type ManagerSshKeyCreateResult =
  | { status: "created"; scope: SshGrantScope; key: SshKeySummary }
  | { status: "denied"; message?: string }
  | { status: "unavailable"; message: string };

/** The SSH key surface bound to ONE chat (omitted → no ssh tools). */
export interface ManagerMcpSsh {
  list(): Promise<ManagerSshKeyListing>;
  request(input: { key: string; reason: string }, signal?: AbortSignal): Promise<ManagerSshKeyRequestResult>;
  create(input: { name: string; comment?: string; reason: string }, signal?: AbortSignal): Promise<ManagerSshKeyCreateResult>;
}

/*
 * The ssh tools' rows in manager-mcp.ts's total records and the broker's
 * self-gated list, spread in from here so adding an ssh tool doesn't grow
 * those files (tools/verify/file-size-ratchet.mjs). The records stay total:
 * a key missing here still fails their `Record<…>` types.
 */
export const SSH_TOOL_WIRE_NAMES = {
  sshKeyList: "ssh_key_list",
  sshKeyRequest: "ssh_key_request",
  sshKeyCreate: "ssh_key_create",
} as const;
type SshToolName = (typeof SSH_TOOL_WIRE_NAMES)[keyof typeof SSH_TOOL_WIRE_NAMES];
export const SSH_TOOL_GATES: Record<SshToolName, "ssh"> = { ssh_key_list: "ssh", ssh_key_request: "ssh", ssh_key_create: "ssh" };
export const sshToolsBound = (ctx: { ssh?: unknown }): Record<SshToolName, boolean> => ({
  ssh_key_list: Boolean(ctx.ssh),
  ssh_key_request: Boolean(ctx.ssh),
  ssh_key_create: Boolean(ctx.ssh),
});
/** Each call IS its card (which offers "deny"), so no tool-call prompt goes in front of it. */
export const SSH_SELF_GATED_TOOLS = ["ssh_key_request", "ssh_key_create"] as const;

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

const createShape = {
  name: SshKeyNameSchema.describe(
    'What the human will see in Settings → SSH keys — say which host and account, e.g. "ai-box (dipduo@10.0.0.77)".',
  ),
  comment: z
    .string()
    .max(200)
    .optional()
    .describe("The comment at the end of the public key line, as it will read in authorized_keys. Defaults to `dispatch:<name>`."),
  reason: requestShape.reason,
};

export function createSshKeyTools(ctx: { ssh?: ManagerMcpSsh; signal?: AbortSignal }) {
  const unavailable = () => textResult("SSH keys aren't available in this session.", true);

  const sshKeyList: ManagerToolDefinition<Record<string, never>> = {
    name: "ssh_key_list",
    description:
      "List the SSH keys stored in Dispatch (name, type, fingerprint, public key) and whether THIS chat may use " +
      "each. Keys are app-level, shared across projects; a chat uses one only after the human grants it via " +
      "ssh_key_request. Check here before asking for a new one with ssh_key_create — never ssh-keygen your own.",
    inputSchema: {},
    handler: async () => {
      const ssh = ctx.ssh;
      if (!ssh) return unavailable();
      const { keys, agent } = await ssh.list();
      const lines = keys.map(
        (k) => `- ${k.name} (${k.type}, ${k.fingerprint}) — ${ACCESS_TEXT[k.access]}\n  ${k.publicKey}`,
      );
      return textResult(
        `${lines.length ? lines.join("\n") : "No SSH keys are stored. ssh_key_create makes one; the human can also add them in Settings → SSH keys."}\n\n` +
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

  const sshKeyCreate: ManagerToolDefinition<typeof createShape> = {
    name: "ssh_key_create",
    description:
      "Make a NEW SSH key (ed25519) in Dispatch for a host none of the stored keys reaches — check ssh_key_list " +
      "first, and ssh_key_request an existing key instead when one fits. Raises ONE card: the human approves " +
      "creating it for this chat or this whole project, or denies (then nothing is created). Returns the public " +
      "key line to install in the host's ~/.ssh/authorized_keys — over whatever access you have today — after " +
      "which plain `ssh` works through SSH_AUTH_SOCK. The private key is generated inside Dispatch and never " +
      "leaves it: don't run ssh-keygen or write key files.",
    inputSchema: createShape,
    handler: async ({ name, comment, reason }, extra): Promise<CallToolResult> => {
      const ssh = ctx.ssh;
      if (!ssh) return unavailable();
      const result = await ssh.create(
        { name, reason, ...(comment ? { comment } : {}) },
        combinedSignal(extraSignal(extra), ctx.signal),
      );
      if (result.status === "unavailable") return textResult(result.message, true);
      if (result.status === "denied") {
        return textResult(
          `The human declined creating "${name}"${result.message ? `: ${result.message}` : "."} No key was made. ` +
            "Don't generate one yourself — carry on without it or say what's blocked.",
        );
      }
      const { agent } = await ssh.list();
      return textResult(
        `Created "${result.key.name}" (${result.key.type}, ${result.key.fingerprint}) and granted it to ` +
          `${result.scope === "project" ? "every chat and sub-app in this project" : "this chat"}.\n` +
          `Install this line in the target account's ~/.ssh/authorized_keys:\n${result.key.publicKey}\n\n${usageText(agent)}`,
      );
    },
  };

  return { sshKeyList, sshKeyRequest, sshKeyCreate };
}
