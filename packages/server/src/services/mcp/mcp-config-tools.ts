/**
 * The `dispatch-mcp` tools — the project's MCP servers: list, add, remove, and
 * warm their caches. The editor behind them is mcp-config-editor.ts.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { ManifestMcpTransportSchema, type ManifestMcpServer } from "@dispatch/shared";
import { textResult } from "./tool-result.js";
import { tool } from "./tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

/**
 * MCP-config editor for this session's project (omitted → no `mcp_*` tools).
 *
 * Backed by the SAME `@dispatch/cli/core` functions the `dispatch mcp` CLI uses, so an agent
 * adding a server in-session and a human adding one at the terminal produce
 * byte-identical config and share every validation rule.
 */
export interface ManagerMcpConfig {
  /** Every server configured in the project's `.dispatch/project.yaml`. */
  list(): Promise<ManifestMcpServer[]>;
  /** Add (or, with `force`, replace) one server. Rejects on a duplicate name. */
  add(
    server: ManifestMcpServer,
    opts: { force?: boolean },
  ): Promise<{ outcome: "added" | "replaced"; manifestPath: string }>;
  /** Remove a server by name; false when there was nothing to remove. */
  remove(name: string): Promise<boolean>;
}

/**
 * On-demand MCP prewarm for this session's checkout (omitted → no
 * `prewarm_mcp` tool). Creating a worktree warms it automatically; this is the
 * re-warm for when the warmed server later died.
 */
export interface ManagerMcpPrewarm {
  /** Warm every server declaring a `prewarm`, in THIS chat's checkout. */
  run(): Promise<{ server: string; ok: boolean; error?: string }[]>;
}

export function createMcpConfigTools(ctx: ManagerMcpContext) {
  /* ------------------------------------------------------- MCP config */

  const mcpList = tool(
    "mcp_list",
    "List the MCP servers configured for THIS project in `.dispatch/project.yaml`. " +
      "Call this before adding one so you don't duplicate a server the project already has, " +
      "and to see the exact names the project's tools are addressed under (`mcp__<name>__<tool>`). " +
      "Note this lists CONFIGURED servers; the manager UI's MCP catalog shows each one's live " +
      "connection status and full tool list.",
    {},
    async (): Promise<CallToolResult> => {
      if (!ctx.mcpConfig) {
        return textResult("MCP config editing is not available in this session.", true);
      }
      try {
        const servers = await ctx.mcpConfig.list();
        if (!servers.length) {
          return textResult(
            "This project has no MCP servers configured yet.\n" +
              "Add one with mcp_add (or `dispatch mcp add` in a terminal).",
          );
        }
        const lines = servers.map((s) => {
          const t = s.transport;
          const detail =
            t.type === "stdio"
              ? `stdio: ${[t.command, ...(t.args ?? [])].join(" ")}${
                  t.env ? ` (env: ${Object.keys(t.env).join(", ")})` : ""
                }`
              : `${t.type}: ${t.url}${
                  t.headers ? ` (headers: ${Object.keys(t.headers).join(", ")})` : ""
                }`;
          return `  • ${s.name} — ${detail}`;
        });
        return textResult(`${servers.length} configured MCP server(s):\n${lines.join("\n")}`);
      } catch (err) {
        return textResult(
          `Could not read the MCP config: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const prewarmMcp = tool(
    "prewarm_mcp",
    "Boot the dev servers this project's MCP servers depend on, in THIS chat's " +
      "checkout, on the ports this checkout leased. Creating a worktree already does " +
      "this automatically — reach for it when a warmed server has since died, or when " +
      "you want the next MCP tool call to be fast instead of paying a cold boot. " +
      "Safe to call repeatedly: a server that adopts an already-healthy one is a no-op.",
    {},
    async (): Promise<CallToolResult> => {
      if (!ctx.prewarm) {
        return textResult("The prewarm_mcp tool is not available in this session.", true);
      }
      try {
        const results = await ctx.prewarm.run();
        if (!results.length) {
          return textResult(
            "No MCP server in this project declares a `prewarm` command, so there is " +
              "nothing to warm. Add one under its `mcpServers` entry in .dispatch/project.yaml.",
          );
        }
        const lines = results.map((r) =>
          r.ok ? `  • ${r.server}: warmed` : `  • ${r.server}: FAILED — ${r.error ?? "unknown"}`,
        );
        return textResult(
          `Prewarmed ${results.filter((r) => r.ok).length}/${results.length}:\n${lines.join("\n")}`,
          results.some((r) => !r.ok),
        );
      } catch (err) {
        return textResult(
          `Prewarm failed: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const mcpAdd = tool(
    "mcp_add",
    "Add an MCP server to THIS project's `.dispatch/project.yaml` — the committable " +
      "config every session in the project loads. Use this whenever the user wants to install, " +
      "add, or connect an MCP server; it is the supported path. Do NOT hand-edit project.yaml, " +
      "`.mcp.json`, or `~/.claude.json` to do this. " +
      "For a local subprocess server pass `command` (+ `args`/`env`); for a remote one pass " +
      "`url` (+ `headers`) and set `transport` to http or sse. " +
      "NEVER put a real API key in a value — write a `${VAR}` placeholder instead (e.g. " +
      '`"Bearer ${LINEAR_API_KEY}"`), which the manager expands from its environment at ' +
      "session launch so the file stays safe to commit. The change takes effect in NEW turns " +
      "without a restart; the tools appear as `mcp__<name>__<tool>`.",
    {
      name: z
        .string()
        .describe("Server name — letters/digits/-/_ only. Becomes the `mcp__<name>__` prefix."),
      transport: z
        .enum(["stdio", "http", "sse"])
        .optional()
        .describe("Defaults to stdio when `command` is given, http when `url` is given."),
      command: z.string().optional().describe("Executable for a stdio server, e.g. 'npx'."),
      args: z.array(z.string()).optional().describe("Args for a stdio server, e.g. ['-y','pkg']."),
      env: z
        .record(z.string(), z.string())
        .optional()
        .describe("Env vars for a stdio server. Use ${VAR} placeholders for secrets."),
      url: z.string().optional().describe("Endpoint for an http/sse server."),
      headers: z
        .record(z.string(), z.string())
        .optional()
        .describe("Headers for an http/sse server. Use ${VAR} placeholders for secrets."),
      force: z
        .boolean()
        .optional()
        .describe("Replace an existing server with this name instead of failing."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.mcpConfig) {
        return textResult("MCP config editing is not available in this session.", true);
      }
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) return textResult("mcp_add requires a name.", true);

      // Infer the transport exactly the way the CLI does, so both entry points
      // accept the same loosely-specified input.
      const kind = args.transport ?? (args.url ? "http" : "stdio");
      let transport;
      try {
        transport =
          kind === "stdio"
            ? ManifestMcpTransportSchema.parse({
                type: "stdio",
                command: args.command,
                ...(args.args?.length ? { args: args.args } : {}),
                ...(args.env && Object.keys(args.env).length ? { env: args.env } : {}),
              })
            : ManifestMcpTransportSchema.parse({
                type: kind,
                url: args.url,
                ...(args.headers && Object.keys(args.headers).length
                  ? { headers: args.headers }
                  : {}),
              });
      } catch {
        return textResult(
          kind === "stdio"
            ? "A stdio server needs a `command` (e.g. 'npx' with args ['-y','some-mcp'])."
            : `A ${kind} server needs a \`url\`.`,
          true,
        );
      }

      try {
        const { outcome, manifestPath } = await ctx.mcpConfig.add(
          { name, transport },
          { force: args.force === true },
        );
        const verb = outcome === "replaced" ? "Replaced" : "Added";
        return textResult(
          `${verb} MCP server "${name}" in ${manifestPath}.\n` +
            `Its tools are available to new turns as \`mcp__${name}__<tool>\` — no restart needed. ` +
            `Open the manager's MCP catalog to see the tools it actually exposes and whether it connected.`,
        );
      } catch (err) {
        return textResult(
          `Could not add "${name}": ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const mcpRemove = tool(
    "mcp_remove",
    "Remove an MCP server from THIS project's `.dispatch/project.yaml`. Use when a server " +
      "is obsolete, broken, or was added by mistake. This edits committed project config that " +
      "affects every teammate — only do it when the user asked for it.",
    {
      name: z.string().describe("The server's name, as shown by mcp_list."),
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.mcpConfig) {
        return textResult("MCP config editing is not available in this session.", true);
      }
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) return textResult("mcp_remove requires a name.", true);
      try {
        const removed = await ctx.mcpConfig.remove(name);
        return removed
          ? textResult(`Removed MCP server "${name}" from this project's config.`)
          : textResult(`No MCP server named "${name}" is configured.`, true);
      } catch (err) {
        return textResult(
          `Could not remove "${name}": ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  return { prewarmMcp, mcpList, mcpAdd, mcpRemove };
}
