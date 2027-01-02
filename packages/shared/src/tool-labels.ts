/**
 * What each tool is called when a PERSON has to pick or recognise one.
 *
 * Settings → Permissions listed raw names and asked for new ones to be typed
 * in, `mcp__dispatch-chat__chat_find` and all. The owner of the product could
 * not tell what the page was for.
 *
 * `MANAGER_TOOL_LABEL` is a total record, so a tool added to the registry
 * without a readable name fails the build instead of showing up here raw.
 */
import {
  MANAGER_TOOL_CATEGORY, managerServerName, parseMcpToolName,
  type ManagerCategory, type ManagerToolName,
} from "./manager-tools.js";
import { PLUGIN_TOOL_SERVER_PREFIX } from "./plugin-api.js";

/**
 * What a call to the tool amounts to, which is what a permission level turns on.
 * `internal` tools touch nothing but the agent's own session, and Claude never
 * asks about them.
 */
export type ToolKind = "read" | "edit" | "shell" | "web" | "internal" | "mcp" | "other";

/** The provider's own tools a permission rule is likely to name, by Claude's names. */
export const BUILTIN_TOOLS: readonly { name: string; label: string; kind: ToolKind }[] = [
  { name: "Read", label: "Read a file", kind: "read" },
  { name: "Grep", label: "Search inside files", kind: "read" },
  { name: "Glob", label: "Find files by name", kind: "read" },
  { name: "Edit", label: "Edit a file", kind: "edit" },
  { name: "Write", label: "Write a file", kind: "edit" },
  { name: "MultiEdit", label: "Several edits to one file", kind: "edit" },
  { name: "NotebookEdit", label: "Edit a notebook", kind: "edit" },
  { name: "Bash", label: "Run a command (Bash)", kind: "shell" },
  { name: "PowerShell", label: "Run a command (PowerShell)", kind: "shell" },
  { name: "Monitor", label: "Run a command and watch it (Monitor)", kind: "shell" },
  { name: "WebSearch", label: "Search the web", kind: "web" },
  { name: "WebFetch", label: "Open a web page", kind: "web" },
  { name: "Agent", label: "Start a subagent", kind: "internal" },
];

/**
 * What Claude works with besides files and commands. A mode that allows only
 * some tools shuts these out too, so it has to be able to name them: without
 * `ToolSearch` it can't load the MCP tools it was allowed.
 */
export const HELPER_TOOLS: readonly { name: string; label: string }[] = [
  { name: "ToolSearch", label: "Look up its other tools" },
  { name: "AskUserQuestion", label: "Ask you a question" },
  { name: "ExitPlanMode", label: "Show you its plan" },
  { name: "Skill", label: "Use a skill" },
  { name: "TodoWrite", label: "Keep a to-do list" },
];

export const MANAGER_CATEGORY_LABEL: Record<ManagerCategory, string> = {
  github: "Pull requests",
  confirm: "Asking you",
  chat: "Chats",
  memory: "Memory",
  config: "Skills, instructions and modes",
  workspace: "Terminals, worktrees and apps",
  mcp: "MCP server setup",
  session: "The agent's own session",
  project: "Projects",
  secrets: "Secrets",
  ssh: "SSH keys",
  issues: "Issues",
  artifacts: "Artifacts",
};

export const MANAGER_TOOL_LABEL: Record<ManagerToolName, string> = {
  create_pr: "Open a pull request",
  approve_pr: "Merge a pull request",
  watch_pr: "Watch a pull request",
  post_review: "Post a review",
  request_review: "Request a review",
  resolve_thread: "Resolve a review thread",
  ask_user: "Ask you a question",
  request_exemption: "Ask to lift a workflow rule",
  request_human_review: "Ask you to review something",
  request_browser_takeover: "Ask you to use the browser",
  spawn_chat: "Start a chat",
  wait_for_chat: "Wait for a chat",
  chat_find: "Find chats",
  chat_read: "Read a chat",
  chat_send: "Message a chat",
  chat_ask: "Ask a chat and wait",
  chat_reply: "Reply to a chat",
  chat_state: "Check what a chat is doing",
  chat_summarize: "Summarize a chat",
  chat_stop: "Stop a chat",
  persona_list: "List personas",
  events_poll: "Check recent events",
  chat_tree: "See a chat's family",
  chat_archive: "Archive or restore a chat",
  attention_list: "See what is waiting on you",
  attention_dismiss: "Dismiss something waiting on you",
  attention_answer: "Answer a waiting question",
  chat_set_mode: "Change a chat's mode",
  chat_set_persona: "Change a chat's persona",
  chat_set_terminal_location: "Change where a chat's terminals run",
  chat_wake: "Queue a message for later",
  chat_wake_list: "List queued wake messages",
  chat_wake_cancel: "Cancel a queued wake message",
  remember: "Save a memory",
  recall: "Recall memories",
  forget: "Delete a memory",
  memory_list: "List memories",
  memory_search: "Search memories",
  memory_history: "See a memory's history",
  memory_similar: "Find similar memories",
  config_list: "List skills and instructions",
  config_read: "Read a skill or instruction",
  config_write: "Write a skill or instruction",
  config_delete: "Delete a skill or instruction",
  mode_list: "List modes",
  mode_read: "Read a mode",
  mode_write: "Create or change a mode",
  mode_delete: "Delete a mode",
  schedule_list: "List scheduled chats",
  schedule_write: "Create or change a scheduled chat",
  schedule_delete: "Delete a scheduled chat",
  worktree: "Manage worktrees",
  terminal: "Run a command (Dispatch terminal)",
  terminal_output: "Read terminal output",
  resource_usage: "See CPU and memory use",
  stop_processes: "Stop its own processes",
  run_subapp: "Start or stop an app",
  mcp_list: "List MCP servers",
  mcp_add: "Add an MCP server",
  mcp_remove: "Remove an MCP server",
  prewarm_mcp: "Prepare an MCP server",
  wait: "Wait a while",
  context_usage: "Check its context size",
  compact_context: "Compact its context",
  project_info: "Read project details",
  project_list: "List projects",
  project_create: "Create a project",
  secret_request: "Ask you for a secret",
  secret_list: "List secret names",
  secret_delete: "Delete a secret",
  ssh_key_list: "List SSH keys",
  ssh_key_request: "Ask to use an SSH key",
  ssh_key_create: "Ask to create an SSH key",
  issue_list: "List issues",
  issue_read: "Read an issue",
  issue_create: "Open an issue",
  issue_comment: "Comment on an issue",
  issue_update: "Change an issue",
  artifact_create: "Publish an artifact",
  artifact_update: "Update an artifact",
  artifact_read: "Read an artifact",
  artifact_list: "List artifacts",
};

const CATEGORY_BY_SERVER = new Map(
  (Object.keys(MANAGER_CATEGORY_LABEL) as ManagerCategory[]).map((c) => [managerServerName(c), c] as const),
);
const BUILTIN_BY_NAME = new Map(BUILTIN_TOOLS.map((t) => [t.name, t]));

/** Claude's bookkeeping tools: they never ask, at any level. */
const INTERNAL_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task", "TodoWrite", "ToolSearch", "Skill"]);

export function toolKind(tool: string): ToolKind {
  if (tool.startsWith("mcp__")) return "mcp";
  return BUILTIN_BY_NAME.get(tool)?.kind ?? (INTERNAL_TOOLS.has(tool) ? "internal" : "other");
}

export interface ToolNaming {
  /** "Find chats", "Every tool from proxmox", or the raw name when nothing better exists. */
  label: string;
  /** The heading it belongs under. */
  group: string;
}

export const BUILTIN_GROUP = "Files, commands and web";
export const HELPER_GROUP = "Claude's own helpers";
const HELPER_BY_NAME = new Map(HELPER_TOOLS.map((t) => [t.name, t.label]));
const words = (name: string) => name.replace(/[_-]+/g, " ").trim();
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The heading for an MCP server's tools: Dispatch's own by purpose, any other by name. */
export function toolServerLabel(server: string): string {
  const category = CATEGORY_BY_SERVER.get(server);
  if (category) return MANAGER_CATEGORY_LABEL[category];
  return server.startsWith(PLUGIN_TOOL_SERVER_PREFIX) ? `${server.slice(PLUGIN_TOOL_SERVER_PREFIX.length)} (plugin)` : server;
}

/** Name one LIST ENTRY for a person: a tool, a whole MCP server, or a `prefix*`. */
export function describeToolEntry(entry: string): ToolNaming {
  if (entry === "*") return { label: "Every tool", group: "Patterns" };
  const pattern = entry.endsWith("*");
  const bare = pattern ? entry.slice(0, -1).replace(/__$/, "") : entry;
  if (bare.startsWith("mcp__") && !bare.slice("mcp__".length).includes("__")) {
    const group = toolServerLabel(bare.slice("mcp__".length));
    // `mcp__git*` also covers a server called github, so only the closed forms
    // may claim to be one server.
    if (!pattern || entry.endsWith("__*")) return { label: `Every tool under ${group}`, group };
  }
  if (pattern) return { label: `Everything starting with ${entry.slice(0, -1)}`, group: "Patterns" };
  const mcp = parseMcpToolName(entry);
  if (mcp) {
    const own = CATEGORY_BY_SERVER.has(mcp.server) && Object.hasOwn(MANAGER_TOOL_CATEGORY, mcp.tool);
    return {
      label: own ? MANAGER_TOOL_LABEL[mcp.tool as ManagerToolName] : sentence(words(mcp.tool)),
      group: toolServerLabel(mcp.server),
    };
  }
  const helper = HELPER_BY_NAME.get(entry);
  return helper ? { label: helper, group: HELPER_GROUP } : { label: BUILTIN_BY_NAME.get(entry)?.label ?? entry, group: BUILTIN_GROUP };
}
