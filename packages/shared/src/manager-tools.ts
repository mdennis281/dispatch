/**
 * THE MANAGER TOOL REGISTRY — which category server serves each Dispatch tool.
 *
 * Dispatch's own toolbox used to be ONE MCP server called `manager`, so every
 * tool was qualified with that one name and a name told you nothing: `forget`
 * and `approve_pr` read as siblings. The toolbox is now partitioned into eight
 * servers by what a tool is FOR, and a name says which.
 *
 * WHY the names are prefixed. The manager servers are merged into a session's
 * `mcpServers` LAST, so they win every name collision — that is deliberate (a
 * project must not be able to shadow `approve_pr`), and it is exactly why the
 * category names cannot be bare. GitHub's own MCP server is conventionally
 * registered as `github`; `memory`, `chat`, `project` and `mcp` are all
 * plausible third-party names too. Bare names would mean a project that
 * configured `github` silently lost its tools, with no error anywhere — the
 * failure mode this whole file exists to make impossible. `dispatch-` is a
 * namespace nobody else claims.
 *
 * THE REGISTRY IS THE MIGRATION. Because it maps bare tool name → category, it
 * is also what rewrites a stale `terminal` entry in a permission allowlist that
 * still carries the retired server's prefix, and what forward-maps a metrics row
 * recorded under the old name so `create_pr` stays ONE series instead of
 * splitting in two at the rename.
 *
 * Adding a tool: add it here AND to the factory. `manager-mcp.ts` cross-checks
 * the two at COMPILE time in both directions, so a tool that exists in one and
 * not the other fails the build rather than going missing at runtime.
 */

/** Each category server, in the order the catalog lists them. */
export const MANAGER_CATEGORIES = [
  "github",
  "confirm",
  "chat",
  "memory",
  "config",
  "workspace",
  "mcp",
  "session",
  "project",
  "secrets",
  "ssh",
  "issues",
  "artifacts",
] as const;

/** One category of Dispatch tool — also the suffix of its server's name. */
export type ManagerCategory = (typeof MANAGER_CATEGORIES)[number];

/** Namespace every Dispatch-served MCP server sits under. */
export const MANAGER_SERVER_PREFIX = "dispatch-";

/** The server name a category is served under, e.g. "github" → "dispatch-github". */
export function managerServerName(category: ManagerCategory): string {
  return `${MANAGER_SERVER_PREFIX}${category}`;
}

/** Every manager server name, for merge-order and catalog code that needs the set. */
export const MANAGER_SERVER_NAMES: readonly string[] = MANAGER_CATEGORIES.map(managerServerName);

const MANAGER_SERVER_SET: ReadonlySet<string> = new Set(MANAGER_SERVER_NAMES);

/**
 * The single server name every manager tool used to live under. Retained ONLY
 * so the things that must still recognise it do — the allowlist migration, the
 * metrics forward-map, and the CI verifier that fails if it reappears in source.
 * Nothing is served under it.
 */
export const LEGACY_MANAGER_SERVER = "manager";

/**
 * Is this MCP server one of Dispatch's own? Excludes the retired `manager`.
 *
 * The right question for anything deciding what to SERVE or REGISTER — nothing
 * is served under the old name. For anything READING a record that predates the
 * split, use {@link isManagerServerOrLegacy} instead.
 */
export function isManagerServer(server: string | undefined): boolean {
  return server !== undefined && MANAGER_SERVER_SET.has(server);
}

/**
 * Is this name in Dispatch's reserved `dispatch-` namespace — a category
 * server, a plugin's tool server (`dispatch-plugin-<id>`), or anything Dispatch
 * adds there later?
 *
 * The predicate for anything that ADMITS a configured server: a declared one
 * under a reserved name never reaches a session. Not for deciding what a tool
 * IS — a plugin's tool is not one of Dispatch's own, which is
 * {@link isManagerServer}'s question.
 */
export function isReservedServerName(server: string | undefined): boolean {
  return !!server && server.startsWith(MANAGER_SERVER_PREFIX);
}

/**
 * The same question, for READ paths that must still recognise history.
 *
 * Chat transcripts are re-rendered from stored rows, so a call recorded before
 * the split is re-read for as long as the chat exists — 267 of 291 transcripts
 * on the install this shipped from. A renderer keyed on {@link isManagerServer}
 * alone silently drops every one of them to generic MCP wire formatting: no
 * shell card for a `terminal` call, no PR grouping, no Dispatch icon. Nothing
 * errors, so nothing reports it.
 *
 * Use this wherever a stored name is being INTERPRETED, and the strict form
 * wherever a name is being produced.
 */
export function isManagerServerOrLegacy(server: string | undefined): boolean {
  return isManagerServer(server) || server === LEGACY_MANAGER_SERVER;
}

/**
 * The category serving each tool, keyed by its bare (wire) name.
 *
 * Seeded from `MANAGER_TOOL_GATE`'s capability bindings, which were already this
 * taxonomy in all but name — a tool's gating service is very nearly a statement
 * of what it is for. Where they differ it is deliberate: `chat_find`/`chat_read`/
 * `project_info` share one `inspect` binding but answer two different questions,
 * and `wait_for_chat` is gated on nothing yet blocks on a PEER chat, which is a
 * chat concern rather than a self-pacing one.
 */
export const MANAGER_TOOL_CATEGORY = {
  /* github — everything that moves a pull request along. */
  create_pr: "github",
  approve_pr: "github",
  watch_pr: "github",
  post_review: "github",
  request_review: "github",
  resolve_thread: "github",

  /* confirm — the tools whose whole purpose is to put a card in front of a
     human and wait. Each runs its own gate, which is why they are also in
     `SELF_GATED_TOOLS`. */
  ask_user: "confirm",
  request_exemption: "confirm",
  request_human_review: "confirm",
  request_browser_takeover: "confirm",

  /* chat — other chats: start one, wait on one, find one, read one, and talk
     to one. The messaging four are the only WRITE path into another chat. */
  spawn_chat: "chat",
  wait_for_chat: "chat",
  chat_find: "chat",
  chat_read: "chat",
  chat_send: "chat",
  chat_ask: "chat",
  chat_reply: "chat",
  chat_state: "chat",
  chat_summarize: "chat",
  chat_stop: "chat",
  /* …and the personas a new chat can be started as — spawn_chat's personaId. */
  persona_list: "chat",
  /* …and the event feed: "what finished, merged or needs me since I looked".
     In `chat` rather than a category of its own because the connector that
     needs it most holds this mount already, and a poll is a read about chats. */
  events_poll: "chat",
  /* …and a chat's family: parent, spawned children, reviewer chats. */
  chat_tree: "chat",
  /* …and archiving/restoring one without stopping it (chat_stop stops). */
  chat_archive: "chat",
  /* …and the global attention queue, read from outside: the first thing a
     connector is asked is "what's waiting on me?". */
  attention_list: "chat",
  attention_dismiss: "chat",
  attention_answer: "chat",
  /* …and the two POSTURE writes: re-pointing a chat at a mode or a persona.
     They ride the same `messaging` binding as `chat_send`, because both are
     the same kind of act — reaching into another chat and changing what it
     does next — and want the same attribution and rate-limit story. */
  chat_set_mode: "chat",
  chat_set_persona: "chat",
  chat_set_terminal_location: "chat",
  /* …and a message for later: this chat's own, or another's. */
  chat_wake: "chat",
  chat_wake_list: "chat",
  chat_wake_cancel: "chat",

  /* memory — the durable write surface plus the curation reads. */
  remember: "memory",
  recall: "memory",
  forget: "memory",
  memory_list: "memory",
  memory_search: "memory",
  memory_history: "memory",
  memory_similar: "memory",

  /* config — authoring the INSTRUCTIONS, SKILLS, PERSONAS and MODES a session
     is given, the same way memory authors durable facts. Separate from `mcp` on
     purpose: `mcp_*` wires up external SERVERS through the CLI's config core,
     while these write the prose (`instructions/*.md`, `personas/*.md`), the
     procedures (`skills/<name>/SKILL.md`) and the permission postures
     (`modes/<id>.yaml`) that shape how an agent works here. Modes get their own
     four tools rather than a fourth `kind` on `config_*`: a mode is a structured
     record (permissionMode + optional overlay), not a markdown body. */
  config_list: "config",
  config_read: "config",
  config_write: "config",
  config_delete: "config",
  mode_list: "config",
  mode_read: "config",
  mode_write: "config",
  mode_delete: "config",
  /* …and `.dispatch/schedules/`: prompts that run on a cron. */
  schedule_list: "config",
  schedule_write: "config",
  schedule_delete: "config",

  /* workspace — where the work physically happens: trees, shells, running apps. */
  worktree: "workspace",
  terminal: "workspace",
  terminal_output: "workspace",
  run_subapp: "workspace",
  /* …and what all of it costs the machine, and stopping some of it. */
  resource_usage: "workspace",
  stop_processes: "workspace",

  /* mcp — reading and editing the project's own MCP configuration. */
  mcp_list: "mcp",
  mcp_add: "mcp",
  mcp_remove: "mcp",
  prewarm_mcp: "mcp",

  /* session — the agent acting on ITSELF: its clock and its context window. */
  wait: "session",
  context_usage: "session",
  compact_context: "session",

  /* project — what Dispatch knows about a project as a whole. */
  project_info: "project",
  project_list: "project",
  project_create: "project",

  /* secrets — asking the human for a credential and naming the ones stored. No
     tool here returns a value: `secret_request` collects one on a card that
     never shows it to the model, and consumers refer to it as `${secret:NAME}`. */
  secret_request: "secrets",
  secret_list: "secrets",
  secret_delete: "secrets",

  /* ssh — app-level SSH keys a chat may be granted. Neither tool returns a
     private key: a grant makes the key usable through the chat's
     SSH_AUTH_SOCK, which only ever hands out signatures. */
  ssh_key_list: "ssh",
  ssh_key_request: "ssh",
  ssh_key_create: "ssh",

  /* issues — the project's issue tracker, whichever provider hosts it. Its own
     category rather than `github`: that server is the PR loop, and issues are
     meant to outlive GitHub being the only tracker. */
  issue_list: "issues",
  issue_read: "issues",
  issue_create: "issues",
  issue_comment: "issues",
  issue_update: "issues",

  /* artifacts — rendered pages, SVGs and documents the agent publishes for the
     human to look at in a pane beside the chat. Its own category rather than
     `workspace`: nothing here touches a tree or a process, and an agent looking
     for "show the human something" should find it by name. */
  artifact_create: "artifacts",
  artifact_update: "artifacts",
  artifact_read: "artifacts",
  artifact_list: "artifacts",
} as const satisfies Record<string, ManagerCategory>;

/** Bare name of every tool Dispatch serves. */
export type ManagerToolName = keyof typeof MANAGER_TOOL_CATEGORY;

/**
 * Which tools an INTEGRATION may call — the external MCP mount
 * (`/api/mcp/integration/<category>`) serves a category server built from a
 * context that has no self chat, and this is what decides which of its tools
 * are registered there.
 *
 * THE RULE: a tool that acts on the calling chat's own session, shell or tree,
 * or that puts a card in front of the human on the calling chat's behalf, is
 * NOT external. There is no calling chat, so `wait` has nothing to pace,
 * `terminal` has no cwd to open in, and `ask_user` has no transcript to put a
 * card in. Everything that reads or messages OTHER chats, reads projects, or
 * curates memory and issues is external; so is `spawn_chat`, whose own consent
 * card still applies when a context can host one.
 *
 * Every `*_write` / `*_delete` editor and the `mcp_*` config editors are out
 * regardless of whether they technically need a chat: a bearer token that can
 * rewrite the instructions every agent reads is a very different grant from
 * one that can read a transcript, and v1 does not offer it.
 *
 * A TOTAL record over {@link ManagerToolName}, so a tool added to the registry
 * without a verdict here fails the build instead of being served (or not) by
 * accident. `manager-mcp.ts` cross-checks it against the factory the same way
 * it does `TOOL_WIRE_NAME`.
 */
export const MANAGER_TOOL_EXTERNAL: Record<ManagerToolName, boolean> = {
  /* github — every one acts on the calling chat's PR loop. */
  create_pr: false,
  approve_pr: false,
  watch_pr: false,
  post_review: false,
  request_review: false,
  resolve_thread: false,

  /* confirm — a card in front of the human, on the calling chat's behalf. */
  ask_user: false,
  request_exemption: false,
  request_human_review: false,
  request_browser_takeover: false,

  /* chat — reaching OTHER chats is the whole point of an integration. */
  spawn_chat: true,
  wait_for_chat: true,
  chat_find: true,
  chat_read: true,
  chat_send: true,
  chat_ask: true,
  chat_reply: true,
  chat_state: true,
  /* …and so is having a model read one for you — it spends the CHAT's own account, rate-limited per caller. */
  chat_summarize: true,
  /* …and calling one off: interrupt any visible chat's turn, archive only one it started. */
  chat_stop: true,
  /* …and naming the persona a chat it starts runs as: a read of resolved definitions. */
  persona_list: true,
  /* …and polling the derived event feed — a read, scoped per event type. */
  events_poll: true,
  /* …and reading a chat's family — the sidebar's nesting, as data. */
  chat_tree: true,
  /* …and archive/restore — archive only its own chats, restore any visible one. */
  chat_archive: true,
  /* …and reading the attention queue, behind `attention:read`. */
  attention_list: true,
  /* …and clearing it, behind `attention:answer`; blocking kinds only by name. */
  attention_dismiss: true,
  /* …and answering a QUESTION card (never a permission one), behind `attention:answer`. */
  attention_answer: true,
  /* …but re-posturing a chat is a write into its configuration, not a message. */
  chat_set_mode: false,
  chat_set_persona: false,
  chat_set_terminal_location: false,
  /* …and a wake is queued by a chat, which is who it is attributed to. */
  chat_wake: false,
  chat_wake_list: false,
  chat_wake_cancel: false,

  /* memory — the durable store, bound to a project rather than a chat. */
  remember: true,
  recall: true,
  forget: true,
  memory_list: true,
  memory_search: true,
  memory_history: true,
  memory_similar: true,

  /* config — reads only. */
  config_list: true,
  config_read: true,
  config_write: false,
  config_delete: false,
  mode_list: true,
  mode_read: false,
  mode_write: false,
  mode_delete: false,
  schedule_list: false,
  schedule_write: false,
  schedule_delete: false,

  /* workspace — the calling chat's own shells, trees and apps. */
  worktree: false,
  terminal: false,
  terminal_output: false,
  run_subapp: false,
  resource_usage: false,
  stop_processes: false,

  /* mcp — editors of the project's own config. */
  mcp_list: false,
  mcp_add: false,
  mcp_remove: false,
  prewarm_mcp: false,

  /* session — the agent acting on ITSELF; there is no self here. */
  wait: false,
  context_usage: false,
  compact_context: false,

  /* project — reads. `project_create` is NOT offered to integrations: a token
     is fenced off the SPA's project-create route on purpose, and handing it the
     same power through the MCP mount would undo that fence by the side door. */
  project_info: true,
  project_list: true,
  project_create: false,

  /* secrets — `secret_request` is a card; the rest are the same grant family. */
  secret_request: false,
  secret_list: false,
  secret_delete: false,

  /* ssh — the grant lands on a chat and is served through that chat's shells,
     which an integration doesn't have. */
  ssh_key_list: false,
  ssh_key_request: false,
  ssh_key_create: false,

  /* issues — the tracker is per project, not per chat. */
  issue_list: true,
  issue_read: true,
  issue_create: true,
  issue_comment: true,
  issue_update: true,

  /* artifacts — published INTO the calling chat; with no chat there is no pane. */
  artifact_create: false,
  artifact_update: false,
  artifact_read: false,
  artifact_list: false,
};

/** Bare names of the tools in one category an integration may call. */
export function externalManagerTools(category: ManagerCategory): ManagerToolName[] {
  return managerToolsInCategory(category).filter((name) => MANAGER_TOOL_EXTERNAL[name]);
}

/** Every bare tool name, for iteration. */
export const MANAGER_TOOL_NAMES = Object.keys(MANAGER_TOOL_CATEGORY) as ManagerToolName[];

/** Bare tool names served by one category. */
export function managerToolsInCategory(category: ManagerCategory): ManagerToolName[] {
  return MANAGER_TOOL_NAMES.filter((name) => MANAGER_TOOL_CATEGORY[name] === category);
}

/** The qualified name an agent sees, e.g. "create_pr" → "mcp__dispatch-github__create_pr". */
export function managerToolQualifiedName(tool: ManagerToolName): string {
  return `mcp__${managerServerName(MANAGER_TOOL_CATEGORY[tool])}__${tool}`;
}

/** Parse `mcp__<server>__<tool>`. Returns undefined for a non-MCP tool name. */
export function parseMcpToolName(
  name: string,
): { server: string; tool: string } | undefined {
  if (!name.startsWith("mcp__")) return undefined;
  const rest = name.slice("mcp__".length);
  const i = rest.indexOf("__");
  // A malformed `mcp__foo` (no tool half) is still an MCP call. Attribute the
  // whole remainder to both halves rather than silently reading it as a
  // built-in tool literally named `mcp__foo`.
  return i >= 0 ? { server: rest.slice(0, i), tool: rest.slice(i + 2) } : { server: rest, tool: rest };
}

/** Prefix a stale per-TOOL allowlist entry carries. */
export const LEGACY_MANAGER_TOOL_PREFIX = `mcp__${LEGACY_MANAGER_SERVER}__`;

/**
 * The bare whole-server form — Claude Code writes `mcp__<server>` to allow every
 * tool on a server, and `mcp__<server>__<tool>` to allow one.
 *
 * Spelled separately because it is NOT a prefix match: `mcp__managerx__foo`
 * starts with the same characters and belongs to somebody else entirely.
 */
export const LEGACY_MANAGER_SERVER_ENTRY = `mcp__${LEGACY_MANAGER_SERVER}`;

/**
 * Does this entry name the retired server as a whole? Covers all three spellings
 * a permission list uses for "every tool here": the bare server name, its `__`
 * form, and a `__*` wildcard.
 */
function isLegacyWholeServerEntry(entry: string): boolean {
  if (!entry.startsWith(LEGACY_MANAGER_SERVER_ENTRY)) return false;
  // Whatever follows the server name: "" (bare), "__", "__*", or an argument
  // scope like "(cd *)". Anything else — `x__foo`, `2`, `-thing` — is a
  // DIFFERENT server whose name merely starts the same way.
  const rest = entry.slice(LEGACY_MANAGER_SERVER_ENTRY.length);
  return rest === "" || rest === "__" || rest === "__*" || rest.startsWith("(");
}

/**
 * The per-category entries a whole-server permission expands to.
 *
 * The suffix rides along, so a scoped `…(cd *)` stays scoped on all eight —
 * dropping it would widen a permission the human deliberately narrowed.
 */
function expandWholeServer(entry: string): string[] {
  const suffix = entry.slice(LEGACY_MANAGER_SERVER_ENTRY.length);
  return MANAGER_SERVER_NAMES.map((name) => `mcp__${name}${suffix}`);
}

/**
 * Rewrite one reference carrying the retired server's prefix to its category
 * server.
 * Returns null when `name` is not a legacy manager reference, or names a tool
 * that no longer exists — a dead entry is left ALONE rather than guessed at, so
 * a rename never invents a permission for a tool nobody has.
 *
 * Idempotent by construction: an already-migrated name doesn't start with the
 * legacy prefix, so re-running the migration is a no-op rather than a
 * double-rewrite.
 *
 * Handles the trailing-argument form Claude Code's allowlists use — a scoped
 * `terminal(cd *)` entry keeps its `(cd *)` suffix — because dropping it would
 * silently WIDEN a scoped permission into a blanket one.
 */
export function migrateManagerToolName(name: string): string | null {
  if (!name.startsWith(LEGACY_MANAGER_TOOL_PREFIX)) return null;
  const rest = name.slice(LEGACY_MANAGER_TOOL_PREFIX.length);
  const paren = rest.indexOf("(");
  const tool = paren >= 0 ? rest.slice(0, paren) : rest;
  const suffix = paren >= 0 ? rest.slice(paren) : "";
  // A whole-server wildcard covered the whole toolbox; it cannot be expressed as
  // one new name, so the caller expands it (see `migrateToolList`).
  if (!isManagerToolName(tool)) return null;
  return `mcp__${managerServerName(MANAGER_TOOL_CATEGORY[tool])}__${tool}${suffix}`;
}

/** Is this a bare tool name Dispatch still serves? */
export function isManagerToolName(name: string): name is ManagerToolName {
  return Object.prototype.hasOwnProperty.call(MANAGER_TOOL_CATEGORY, name);
}

/** What {@link migrateToolList} changed, for the log line that records it. */
export interface ToolListMigration {
  /** The list after migration — identical array contents when nothing changed. */
  tools: string[];
  /** `old → new` for each entry rewritten. Empty when the list was already current. */
  changed: { from: string; to: string }[];
  /** Legacy entries naming a tool that no longer exists; left untouched. */
  unknown: string[];
}

/**
 * Migrate an allow/deny list of tool names off the retired `manager` server.
 *
 * WHY this is not optional. A permission entry that stops matching does not
 * error — it silently stops granting, and the symptom is a permission prompt on
 * a tool that was approved months ago. Nobody reports that as a regression;
 * they just click through it. So the rename has to carry the allowlists with it.
 *
 * A whole-server permission — the bare server name, its `__` form, or a `__*`
 * wildcard — expands to one entry per category, because the category servers
 * together are what the one server used to be. Collapsing it to a single
 * category would REVOKE seven eighths of a permission the human granted.
 */
export function migrateToolList(tools: readonly string[]): ToolListMigration {
  const out: string[] = [];
  const changed: { from: string; to: string }[] = [];
  const unknown: string[] = [];
  const seen = new Set<string>();
  /** Add unless already present. Returns false when it was a duplicate, so a
   *  second copy of the same entry doesn't get its own line in the boot log. */
  const push = (value: string): boolean => {
    if (seen.has(value)) return false;
    seen.add(value);
    out.push(value);
    return true;
  };
  for (const entry of tools) {
    // Tested BEFORE the per-tool prefix: the bare server entry is not a prefix
    // match, and the `__` form is a whole-server permission AND a prefix at once.
    if (isLegacyWholeServerEntry(entry)) {
      for (const expanded of expandWholeServer(entry)) {
        if (push(expanded)) changed.push({ from: entry, to: expanded });
      }
      continue;
    }
    if (!entry.startsWith(LEGACY_MANAGER_TOOL_PREFIX)) {
      push(entry);
      continue;
    }
    const renamed = migrateManagerToolName(entry);
    if (renamed === null) {
      unknown.push(entry);
      push(entry);
      continue;
    }
    if (push(renamed)) changed.push({ from: entry, to: renamed });
  }
  return { tools: out, changed, unknown };
}

/**
 * Does this text still mention the retired server? Used by the boot check that
 * warns about config Dispatch does NOT own (a repo's `.claude/settings.json`),
 * where the honest move is to tell the human rather than rewrite their file.
 */
export function mentionsLegacyManagerServer(text: string): boolean {
  return LEGACY_MENTION_RE.test(text);
}

/**
 * Every spelling of the retired server in a config file: the bare server entry
 * on its own, and its per-tool / `__*` / `__` forms.
 *
 * The trailing lookahead is what stops a LONGER server name from being reported
 * as ours. It excludes `-` and `.` as well as word characters: both are legal in
 * a server name (`dispatch-github` is one), so `\w` alone let a `manager-thing`
 * or `manager.foo` server match, and the warning then named a bare entry that
 * appeared nowhere in the file. `String.raw` because a plain
 * template literal eats the backslash: `\w` becomes `w`, the lookahead silently
 * degrades to "not followed by the letter w", and the guard stops guarding.
 *
 * Not a `g` regex either: a shared `lastIndex` makes `.test()` alternate
 * true/false on identical input.
 */
const LEGACY_MENTION_RE = new RegExp(
  String.raw`${LEGACY_MANAGER_SERVER_ENTRY}(?:__[A-Za-z0-9_*]*)?(?![\w.-])`,
);

/** Every distinct legacy reference in a blob of config, for a warning that names them. */
export function findLegacyManagerMentions(text: string): string[] {
  return [...new Set(text.match(new RegExp(LEGACY_MENTION_RE, "g")) ?? [])];
}

/**
 * The longest any bounded Dispatch tool blocks on its own. Here rather than in
 * the server's tool definitions because a runtime adapter has to know them: a
 * Codex `tool_timeout_sec` shorter than these cuts a legitimate `wait` off
 * mid-call, and the adapter lives in a provider plugin that cannot import the
 * server.
 */
/** Hard ceiling on a single `wait` (also the default `wait_for_chat` timeout). */
export const WAIT_CAP_SECONDS = 3600;
/** Longest inactivity timeout an agent may put on a question card. */
export const ASK_USER_TIMEOUT_CAP_SECONDS = 3_600;
