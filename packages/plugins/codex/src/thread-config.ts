import type { HarnessSessionSpec } from "@dispatch/shared";

/**
 * Codex's per-call deadline for Dispatch's own MCP servers, in seconds.
 *
 * Left unset, Codex cuts every `tools/call` off at 300s. `watch_pr` and
 * `wait_for_chat` then error at five minutes, when they should return their
 * documented "timed out, call again" result. A review card answered after that
 * cutoff lost its verdict on 2026-09-12.
 *
 * One minute past the longest any bounded Dispatch tool waits on its own (the
 * hour `WAIT_CAP_SECONDS` / `ASK_USER_TIMEOUT_CAP_SECONDS` allow). Every one
 * of them returns normally, and nothing blocks longer than about an hour. It
 * was a day in #212, and Michael rejected that as far too long. A review or
 * question card still open past the deadline doesn't lose its answer: the
 * broker delivers it as a message.
 */
export const MANAGER_TOOL_TIMEOUT_SEC = 61 * 60;

/** Translate Dispatch MCP/config vocabulary to Codex's config.toml keys. */
export function threadConfig(spec: HarnessSessionSpec, extra?: Record<string, unknown>): Record<string, unknown> {
  const configured = { ...(extra ?? {}) };
  const servers: Record<string, Record<string, unknown>> = {};
  for (const [name, raw] of Object.entries(spec.mcpServers)) {
    if (raw.url) {
      servers[name] = {
        url: raw.url,
        ...(raw.headers ? { http_headers: raw.headers } : {}),
      };
    } else if (raw.command) {
      servers[name] = {
        command: raw.command,
        ...(raw.args ? { args: raw.args } : {}),
        ...(raw.cwd ? { cwd: raw.cwd } : {}),
        ...(raw.env ? { env: raw.env } : {}),
      };
    }
  }
  if (spec.managerMcp?.transport === "http") {
    // One entry per category server. Codex has no notion of an in-process MCP,
    // so each gets its own streamable-HTTP endpoint on the bridge — same token,
    // different path.
    const { token } = spec.managerMcp;
    for (const [name, url] of Object.entries(spec.managerMcp.urls)) {
      servers[name] = {
        url,
        http_headers: { Authorization: `Bearer ${token}` },
        tool_timeout_sec: MANAGER_TOOL_TIMEOUT_SEC,
      };
    }
  }
  if (Object.keys(servers).length) {
    configured.mcp_servers = {
      ...((configured.mcp_servers as Record<string, unknown> | undefined) ?? {}),
      ...servers,
    };
  }
  if (spec.autoCompact !== false && spec.contextTokenLimit) {
    configured.model_auto_compact_token_limit = spec.contextTokenLimit;
  }
  if (spec.env && Object.keys(spec.env).length) {
    // One app-server serves every chat on this account, so the chat's own
    // env (its ssh-agent's SSH_AUTH_SOCK) can't ride the process — it goes
    // on the thread instead, as `shell_environment_policy.set`, which Codex
    // applies to every command the thread runs. Only `set` is touched; the
    // operator's `inherit`/`exclude` stay theirs.
    const policy = (configured.shell_environment_policy as Record<string, unknown> | undefined) ?? {};
    configured.shell_environment_policy = {
      ...policy,
      set: { ...((policy.set as Record<string, string> | undefined) ?? {}), ...spec.env },
    };
  }
  return configured;
}
