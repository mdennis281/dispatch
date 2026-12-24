/**
 * The `dispatch-secrets` tools — ask the human for a token on a card, list what
 * is stored, delete one. No tool here returns a value; see `secrets.ts` in
 * shared.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod";
import {
  SECRET_WHY_MAX,
  SECRET_SCOPES,
  SecretNameSchema,
  type SecretRefreshReport,
  type SecretScope,
  type SecretSummary,
} from "@dispatch/shared";
import { textResult } from "./tool-result.js";
import { tool, extraSignal, combinedSignal } from "./tool-kit.js";
import type { ManagerMcpContext } from "./manager-mcp.js";

export type ManagerSecretRequestResult =
  | { status: "saved"; name: string; scope: SecretScope; replaced: boolean; refresh: SecretRefreshReport }
  | { status: "skipped"; message?: string }
  | { status: "unavailable"; message: string };

export type ManagerSecretDeleteResult =
  | { status: "deleted"; refresh: SecretRefreshReport }
  | { status: "not_found" }
  | { status: "declined"; message?: string };

/** One secret as the agent may see it: its name, where it lives, and who uses it. */
export type ManagerSecretListing = SecretSummary & { usedBy: string[] };

/**
 * The secret surface a session is bound to. Every method names secrets and
 * none reads one: an agent that needs a credential asks the human for it
 * through `request`, and uses it as `${secret:NAME}` in config.
 */
export interface ManagerMcpSecrets {
  request(
    input: { name: string; scope: SecretScope; why: string },
    signal?: AbortSignal,
  ): Promise<ManagerSecretRequestResult>;
  list(): Promise<{
    secrets: ManagerSecretListing[];
    /** Referenced by this project's config with no stored value anywhere. */
    missing: Array<{ name: string; usedBy: string[] }>;
  }>;
  remove(input: { name: string; scope: SecretScope }): Promise<ManagerSecretDeleteResult>;
}

/** One line per refreshed thing, for the agent — or the fact nothing uses it yet. */
function refreshText(r: SecretRefreshReport, name: string): string {
  const lines: string[] = [];
  if (r.mcpServers.length) lines.push(`MCP servers reloaded: ${r.mcpServers.join(", ")}`);
  if (r.chatsRefreshed.length) lines.push(`live chats reconnected: ${r.chatsRefreshed.length}`);
  if (r.chatsOnNextSession.length) {
    lines.push(`chats that pick it up on their next session: ${r.chatsOnNextSession.length}`);
  }
  if (r.subAppsRestarted.length) lines.push(`sub-apps restarted: ${r.subAppsRestarted.join(", ")}`);
  if (!lines.length) {
    return (
      `Nothing references it yet. Use \`\${secret:${name}}\` in an MCP server's env/headers ` +
      "(mcp_add) or a sub-app's env, and it is filled in there."
    );
  }
  return lines.join("\n");
}

export function createSecretTools(ctx: ManagerMcpContext) {
  const secretRequest = tool(
    "secret_request",
    "Ask the human to store a secret (API key, token, password) under a NAME, and wait. The " +
      "value is typed into a card and saved straight to Dispatch's encrypted store: it never " +
      "passes through this conversation, and no tool can read it back. So NEVER ask the human " +
      "to paste a secret into chat, and never write one into config — reference it as " +
      "`${secret:NAME}` in an MCP server's env/headers or a sub-app's env instead. Saving (or " +
      "replacing) it refreshes everything that references it: the project config reloads, " +
      "affected MCP servers reconnect in live chats, and running sub-apps restart. Check " +
      "secret_list first — it may already exist.",
    {
      name: SecretNameSchema.describe("Env-style name, e.g. LINEAR_API_KEY."),
      scope: z
        .enum(SECRET_SCOPES)
        .optional()
        .describe(
          "'project' (default) — only this project resolves it; 'global' — every project " +
            "does, unless a project defines its own of the same name.",
        ),
      why: z
        .string()
        .min(1)
        .max(SECRET_WHY_MAX)
        .describe("One sentence the human reads on the card: what needs it, and where to get it."),
    },
    async ({ name, scope, why }, extra): Promise<CallToolResult> => {
      const secrets = ctx.secrets;
      if (!secrets) return textResult("Secrets aren't available in this session.", true);
      const result = await secrets.request(
        { name, scope: scope ?? "project", why },
        combinedSignal(extraSignal(extra), ctx.signal),
      );
      if (result.status === "unavailable") return textResult(result.message, true);
      if (result.status === "skipped") {
        return textResult(
          `The human did not provide ${name}${result.message ? ` (${result.message})` : ""}. ` +
            "Don't ask for the value in chat instead — carry on without it or say what's blocked.",
        );
      }
      return textResult(
        `${result.replaced ? "Replaced" : "Stored"} ${result.scope} secret ${result.name}. ` +
          `Reference it as \${secret:${result.name}}.\n${refreshText(result.refresh, result.name)}`,
      );
    },
  );

  const secretList = tool(
    "secret_list",
    "List the secrets this project can resolve — names, scope and what references each — plus " +
      "any `${secret:NAME}` the project's config uses that has no value yet. Never returns values.",
    {},
    async (): Promise<CallToolResult> => {
      const secrets = ctx.secrets;
      if (!secrets) return textResult("Secrets aren't available in this session.", true);
      const { secrets: rows, missing } = await secrets.list();
      const lines = rows.map(
        (r) =>
          `- ${r.name} (${r.scope})${r.usedBy.length ? ` — used by ${r.usedBy.join(", ")}` : " — unused"}`,
      );
      for (const m of missing) lines.push(`- ${m.name} — MISSING, referenced by ${m.usedBy.join(", ")}`);
      return textResult(
        `${lines.length ? lines.join("\n") : "No secrets stored or referenced."}\n` +
          JSON.stringify({ secrets: rows, missing }),
      );
    },
  );

  const secretDelete = tool(
    "secret_delete",
    "Delete a stored secret. The human confirms on a card first. Anything referencing it is " +
      "refreshed and will see an empty value.",
    {
      name: SecretNameSchema,
      scope: z.enum(SECRET_SCOPES).optional().describe("Default 'project'."),
    },
    async ({ name, scope }): Promise<CallToolResult> => {
      const secrets = ctx.secrets;
      if (!secrets) return textResult("Secrets aren't available in this session.", true);
      const result = await secrets.remove({ name, scope: scope ?? "project" });
      if (result.status === "not_found") {
        return textResult(`No ${scope ?? "project"} secret named ${name}.`, true);
      }
      if (result.status === "declined") {
        return textResult(`The human declined deleting ${name}${result.message ? `: ${result.message}` : "."}`);
      }
      return textResult(`Deleted ${name}.\n${refreshText(result.refresh, name)}`);
    },
  );

  return { secretRequest, secretList, secretDelete };
}
