/**
 * The `mode_*` tools on `dispatch-config` — list, read, write and delete the
 * named permission postures a chat can switch to. The editor behind them is
 * mode-editor.ts.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import { PermissionModeSchema } from "@dispatch/shared";
import { clampBody } from "../memory.js";
import { textResult } from "./tool-result.js";
import { tool } from "./tool-kit.js";
import { type ModeScope, type WritableModeScope, MODE_SCOPES } from "./mode-editor.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

export function createModeTools(ctx: ManagerMcpContext) {
  /* ------------------------------------------------------------------ modes
   * A mode is the one authored thing that is NOT a markdown body: a named
   * permission posture plus an optional overlay. It gets its own four tools
   * rather than a fourth `kind` on `config_*` so the arguments can be typed —
   * `permissionMode` is an enum the SDK enforces, not prose. */

  const modeScopeArg = z
    .enum(MODE_SCOPES)
    .optional()
    .describe(
      "project = committed in this repo's .dispatch/modes/ (the default, and the only " +
        "one teammates get; wins on an id collision). global = this machine's Dispatch " +
        "store, every project here. plugin = contributed by an installed plugin; readable, " +
        "never writable. builtin = the fixed ids Dispatch ships (plan, auto, " +
        "yolo, …); readable, never writable.",
    );

  const writableModeScopeArg = z
    .enum(["project", "global"])
    .optional()
    .describe("Where to write. Defaults to project when this session has one, else global.");

  const permissionModeArg = PermissionModeSchema.describe(
    "The posture the harness runs under while this mode is selected. default = ask on " +
      "every edit and command; acceptEdits = edits go through, commands ask; plan = read-only " +
      "planning; auto = the model decides what needs asking; dontAsk = deny anything that " +
      "would have asked; bypassPermissions = nothing asks.",
  );

  const renderMode = (m: {
    id: string;
    name: string;
    scope: string;
    permissionMode: string;
    description?: string;
  }) =>
    `  • ${m.id} (${m.scope}, ${m.permissionMode})${m.name !== m.id ? ` — ${m.name}` : ""}${
      m.description ? `: ${m.description}` : ""
    }`;

  const modeList = tool(
    "mode_list",
    "List every MODE a chat here can be switched to — the named permission postures " +
      "(plan-only, accept edits, bypass, …) with any instruction overlay they carry — " +
      "across all three scopes: this repo's committed `.dispatch/modes/`, this machine's " +
      "global store, and Dispatch's built-ins. Most specific first, and when the same id " +
      "appears twice the FIRST listing is the one in effect. Call this before mode_write " +
      "so you extend a mode instead of shadowing one, and to find the id to hand to " +
      "chat_set_mode or spawn_chat.",
    {
      scope: modeScopeArg,
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.modes) return textResult("Mode authoring is not available in this session.", true);
      try {
        const all = (await ctx.modes.list()).filter((m) => !args.scope || m.scope === args.scope);
        const seen = new Set<string>();
        const lines = all.map((m) => {
          const shadowed = seen.has(m.id);
          seen.add(m.id);
          return `${renderMode(m)}${shadowed ? " [shadowed by a more specific scope]" : ""}${
            m.instructions ? " [has instructions]" : ""
          }`;
        });
        return textResult(
          `Modes (${all.length}):\n${lines.length ? lines.join("\n") : "  (none)"}\n\n` +
            "Read one with mode_read; create or replace one with mode_write; switch a " +
            "chat with chat_set_mode.",
        );
      } catch (err) {
        return textResult(
          `Could not list modes: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const modeRead = tool(
    "mode_read",
    "Read one mode in full — its posture and the complete instruction overlay. Use it " +
      "before mode_write when you mean to EXTEND a mode: a write replaces the whole " +
      "definition, overlay included.",
    {
      id: z.string().describe("The mode id, as shown by mode_list."),
      scope: modeScopeArg,
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.modes) return textResult("Mode authoring is not available in this session.", true);
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (!id) return textResult("mode_read requires an id.", true);
      try {
        const found = await ctx.modes.read(id, args.scope as ModeScope | undefined);
        if (!found) {
          return textResult(
            `No mode "${id}"${args.scope ? ` in the ${args.scope} scope` : ""}. ` +
              "Call mode_list to see what exists.",
            true,
          );
        }
        const head = [
          `### ${found.id} (${found.scope})`,
          `name: ${found.name}`,
          `permissionMode: ${found.permissionMode}`,
          ...(found.description ? [`description: ${found.description}`] : []),
          // The gate is part of what a mode IS, and `mode_write` replaces the
          // whole definition — so an agent extending a mode has to be able to
          // see the lists here in order to pass them back.
          ...(found.allowedTools
            ? [`allowedTools: ${found.allowedTools.join(", ") || "(none — permits nothing)"}`]
            : []),
          ...(found.disallowedTools?.length
            ? [`disallowedTools: ${found.disallowedTools.join(", ")}`]
            : []),
          ...(found.autoAllowTools?.length
            ? [`autoAllowTools: ${found.autoAllowTools.join(", ")}`]
            : []),
          ...(found.path ? [found.path] : []),
        ];
        return textResult(
          `${head.join("\n")}\n\n${
            found.instructions ? clampBody(found.instructions, 24000) : "(no instruction overlay)"
          }`,
        );
      } catch (err) {
        return textResult(
          `Could not read that mode: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const modeWrite = tool(
    "mode_write",
    "Create or REPLACE a mode — a named permission posture the human (or chat_set_mode) " +
      "can switch any chat here to, optionally with instructions that are appended to the " +
      "system prompt only while the mode is selected. Reach for it when the user wants a " +
      "reusable way of working — a read-only 'audit' mode, a 'trusted' mode that skips the " +
      "edit prompts, a 'careful review' mode with its own rules. The id is derived from " +
      "`name` (kebab-case), and a project mode with the same id as a global or built-in one " +
      "shadows it. This edits COMMITTED config every teammate gets, so write project scope " +
      "when the user asked for a project mode, and global for their own habits. The whole " +
      "definition is replaced — mode_read first if you mean to extend one.",
    {
      name: z
        .string()
        .describe("Display name, e.g. 'Careful review'. Its kebab-case slug becomes the id."),
      permissionMode: permissionModeArg,
      description: z
        .string()
        .optional()
        .describe("One line on WHEN to pick this mode. Shown in listings, never injected."),
      allowedTools: z
        .array(z.string())
        .optional()
        .describe(
          "Only these tools may be called in this mode, by exact name (`Read`, " +
            "`mcp__dispatch-chat__chat_find`) or a whole MCP server (`mcp__dispatch-chat`). " +
            "Omit for 'every tool'. An EMPTY array permits nothing, which is different " +
            "from omitting it.",
        ),
      disallowedTools: z
        .array(z.string())
        .optional()
        .describe(
          "Tools this mode refuses, by exact name, a whole MCP server " +
            "(`mcp__proxmox`, which also covers tools it adds later and keeps the server " +
            "out of the chat) or a `*` pattern (`mcp__*__delete_*`). Applied over `allowedTools`, so a name here wins. Remember that a shell (`Bash`, `PowerShell`, " +
            "`mcp__dispatch-workspace__terminal`) can do almost anything the other " +
            "entries deny — denying `Edit` while allowing `Bash` stops nothing.",
        ),
      autoAllowTools: z
        .array(z.string())
        .optional()
        .describe(
          "Tools that run WITHOUT a permission prompt while this mode is selected, ADDED " +
            "to the app-wide list in Settings → Permissions (never replacing it). An exact " +
            "name, a `prefix*`, or a bare MCP server (`mcp__dispatch-chat`) for all its " +
            "tools. This skips the prompt only — it never overrides `disallowedTools`.",
        ),
      instructions: z
        .string()
        .optional()
        .describe(
          "Markdown appended to the system prompt while the mode is selected. Omit for a " +
            "posture-only mode. Keep it to what differs from normal work — it rides on " +
            "every turn of every chat in the mode.",
        ),
      scope: writableModeScopeArg,
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.modes) return textResult("Mode authoring is not available in this session.", true);
      const name = typeof args.name === "string" ? args.name.trim() : "";
      if (!name) return textResult("mode_write requires a name.", true);
      const scope = (args.scope ?? (ctx.modes.hasProject ? "project" : "global")) as WritableModeScope;
      if (scope === "project" && !ctx.modes.hasProject) {
        return textResult(
          "This session has no project, so there is no `.dispatch/modes/` to write to. " +
            "Use scope:'global' to author for this machine instead.",
          true,
        );
      }
      try {
        const written = await ctx.modes.write({
          scope,
          name,
          permissionMode: args.permissionMode,
          description: args.description?.trim() || undefined,
          allowedTools: args.allowedTools,
          disallowedTools: args.disallowedTools,
          autoAllowTools: args.autoAllowTools,
          instructions: args.instructions?.trim() || undefined,
        });
        return textResult(
          `Wrote the ${scope} mode "${written.id}" (${written.permissionMode})` +
            `${written.path ? ` to ${written.path}` : ""}. ` +
            `Switch a chat to it with chat_set_mode { modeId: "${written.id}" }, or pass it ` +
            "as spawn_chat's modeId.",
        );
      } catch (err) {
        return textResult(
          `Could not write that mode: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  const modeDelete = tool(
    "mode_delete",
    "Delete a project or global mode. A chat pinned to it keeps the id and falls back to " +
      "the default posture on its next resolve, so tell the human which chats were using " +
      "it. This removes COMMITTED config other people rely on; only do it when the user asked.",
    {
      id: z.string().describe("The mode id, as shown by mode_list."),
      scope: writableModeScopeArg,
    },
    async (args): Promise<CallToolResult> => {
      if (!ctx.modes) return textResult("Mode authoring is not available in this session.", true);
      const id = typeof args.id === "string" ? args.id.trim() : "";
      if (!id) return textResult("mode_delete requires an id.", true);
      const scope = (args.scope ?? (ctx.modes.hasProject ? "project" : "global")) as WritableModeScope;
      try {
        const removed = await ctx.modes.remove(id, scope);
        return removed
          ? textResult(`Deleted the ${scope} mode "${id}".`)
          : textResult(
              `No ${scope} mode named "${id}". Built-in modes cannot be deleted; ` +
                "mode_list shows which scope each id lives in.",
              true,
            );
      } catch (err) {
        return textResult(
          `Could not delete that mode: ${err instanceof Error ? err.message : String(err)}`,
          true,
        );
      }
    },
  );

  return { modeList, modeRead, modeWrite, modeDelete };
}
