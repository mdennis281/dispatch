/**
 * Which chat a process belongs to, carried in its environment.
 *
 * Every chat on an account shares one `codex app-server`, so nothing in the
 * process tree says which chat an MCP server under it serves. On a live
 * instance 58 of 85 such processes belonged to nobody. The host puts
 * `DISPATCH_OWNER_*` in the session's env, and whatever a server starts
 * inherits it.
 */
import type { HarnessSessionSpec } from "@dispatch/shared";
import type { CodexConnection } from "./rpc.js";

const OWNER_PREFIX = "DISPATCH_OWNER_";

type Servers = Record<string, Record<string, unknown>>;

/** The owner variables in a session's env. The rest (the chat's ssh agent) is for its shells, not its MCP servers. */
function ownerTags(env: Record<string, string> | undefined): Record<string, string> | undefined {
  const tags = Object.entries(env ?? {}).filter(([key]) => key.startsWith(OWNER_PREFIX));
  return tags.length ? Object.fromEntries(tags) : undefined;
}

/**
 * The thread's `mcp_servers` with every stdio server tagged, including those in
 * the user's own Codex config (`user`, from `config/read`).
 *
 * Codex merges a thread's config into the user's key by key, so a user's server
 * gets an entry holding only the tags: its command and its own env stay as they
 * are. That entry is valid only for a server the config defines. For an HTTP
 * server, or one a Codex plugin brings (absent from `config/read`), Codex
 * refuses the whole thread with "invalid transport", so those get none.
 *
 * Threads in one folder share a single process for some servers (`node_repl`)
 * while its config is the same in each. The tag makes it differ, so every chat
 * then has its own: a process two chats share could be credited to neither.
 */
function tagMcpServers(own: Servers, user: Servers, tags: Record<string, string>): Servers {
  const out: Servers = { ...own };
  for (const name of new Set([...Object.keys(user), ...Object.keys(own)])) {
    const mine = own[name];
    const command = mine?.command ?? (mine?.url ? undefined : user[name]?.command);
    if (!command) continue;
    out[name] = {
      ...mine,
      env: { ...(mine?.env as Record<string, string> | undefined), ...tags, [`${OWNER_PREFIX}ORIGIN`]: `mcp:${name}` },
    };
  }
  return out;
}

/** `config` with the MCP servers this thread will start tagged with the chat they serve. */
export async function withOwnerTags(
  config: Record<string, unknown>,
  spec: Pick<HarnessSessionSpec, "env" | "cwd">,
  conn: Pick<CodexConnection, "call">,
): Promise<Record<string, unknown>> {
  const tags = ownerTags(spec.env);
  if (!tags) return config;
  let user: Servers = {};
  try {
    // With the thread's cwd, or a server from the project's own `.codex/config.toml` is missed.
    const read = await conn.call<{ config?: { mcp_servers?: Servers | null } }>("config/read", {
      cwd: spec.cwd,
      excludeOrigins: true,
    });
    user = read.config?.mcp_servers ?? {};
  } catch {
    // A tag is bookkeeping. A chat opens without it, and Dispatch's own servers are tagged all the same.
  }
  const servers = tagMcpServers((config.mcp_servers as Servers | undefined) ?? {}, user, tags);
  return Object.keys(servers).length ? { ...config, mcp_servers: servers } : config;
}
