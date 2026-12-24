/**
 * The ssh tools' rows in manager-mcp.ts's total records and the broker's
 * self-gated list, spread in from here so adding an ssh tool doesn't grow
 * those files (tools/verify/file-size-ratchet.mjs). The records stay total:
 * a key missing here still fails their `Record<…>` types.
 *
 * Pure data with NO imports, and that is load-bearing: manager-mcp.ts spreads
 * these at module evaluation, and ssh-key-tools.ts used to import manager-mcp.ts.
 * Kept there, the cycle (broker → ssh-keys/service → ssh-key-tools → manager-mcp)
 * evaluated manager-mcp first, spread an uninitialised binding as `{}`, and
 * the whole `dispatch-ssh` server vanished from the catalog without an error.
 * The tool modules take their shared values from tool-kit.ts now, but one stray
 * value import would bring the cycle back, so these rows stay out of its reach.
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
