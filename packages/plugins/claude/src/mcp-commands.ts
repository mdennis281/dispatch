/**
 * The MCP servers Claude Code is running, by name and command.
 *
 * Dispatch hands over some of them itself. The rest come from the user's own
 * settings, a repo's `.mcp.json` and Claude plugins, and only the CLI knows that
 * list. Without it their processes are nameless children of `claude`.
 */
import type { McpServerStatus, Query } from "@anthropic-ai/claude-agent-sdk";
import type { McpCommand } from "@dispatch/shared";

/** Undefined when the CLI cannot say, so the caller keeps what it knew. */
export async function readMcpCommands(query: Query | undefined): Promise<McpCommand[] | undefined> {
  let servers: McpServerStatus[] | undefined;
  try {
    servers = await query?.mcpServerStatus();
  } catch {
    // Too old to be asked, or it exited meanwhile. Nobody awaits this, so it must not reject.
  }
  if (!Array.isArray(servers)) return undefined;
  return servers.flatMap(({ name, config }) => {
    if (!config || !("command" in config) || typeof config.command !== "string") return [];
    // Picked field by field: `config.env` is where the API keys are.
    return [{ name: shortName(name), command: config.command, args: config.args ?? [] }];
  });
}

/** `plugin:pixel-plugin:aseprite` is a server called aseprite. */
function shortName(name: string): string {
  return name.startsWith("plugin:") ? name.slice(name.lastIndexOf(":") + 1) || name : name;
}
