/**
 * THE GLOBAL CHAT — one chat that belongs to no repo.
 *
 * Every other chat in Dispatch is anchored to a project: it has a checkout to
 * work in, a workflow contract, a memory store, a sidebar. That anchoring is
 * load-bearing (`stores/navigation.ts` holds the invariant that the open chat
 * belongs to the focused project), and it is also the thing in the way when
 * what you want is a chat that can SEE ACROSS the install — "which project was
 * that MCP in", "find the chat where we argued about the release channel",
 * "start the work in the-salesman from here".
 *
 * WHY A RESERVED PSEUDO-PROJECT rather than a nullable `Chat.projectId`.
 * Making the id optional is a change every consumer pays for: a hundred-odd
 * `projects.find(p => p.id === chat.projectId)` sites, the navigation
 * invariant, the sidebar, metrics facets, the store's path builder. Each one
 * would need a "no project" branch, and the ones that were forgotten would
 * fail at runtime in the mixed-scope way that invariant exists to prevent.
 *
 * A RESERVED ID satisfies all of them unchanged — it is a real `Project`
 * record with a real (if empty) directory, so navigation, the chat list and
 * the transcript work with no new branch anywhere. The cost moves to one
 * specific, enumerable place: anywhere a list of projects is offered to a
 * human as a repo to act on, this one must be filtered out. {@link realProjects}
 * is that filter, and the call sites are listed in its doc comment so the next
 * picker added is a grep away from knowing it needs one.
 *
 * WHY THE AUTHORITY IS A MODE. "Can see everything, can start work, cannot
 * land anything" is a permission posture, and Dispatch already has exactly one
 * mechanism for those — see {@link GLOBAL_MODE}. Expressing it as bespoke
 * `if (isGlobalProject(...))` branches inside tool handlers would scatter the
 * rule across every handler and leave the next tool ungated by default.
 */
import type { ModeConfig, Project } from "./domain.js";
import type { PostureLayers, PostureProject } from "./chat-posture.js";
import { mcpSpelling } from "./mcp-spelling.js";

/* ----------------------------------------------------------- the pseudo-project */

/**
 * The reserved project id the global chat lives under.
 *
 * Double-underscored so it cannot collide with a slug any real project would
 * be given, and still inside the store's entity-id allowlist
 * (`/^[A-Za-z0-9_-]{1,64}$/`) because it becomes a path segment for the chat
 * directory and the global memory store.
 */
export const GLOBAL_PROJECT_ID = "__global__";

/** What the pseudo-project is called wherever it IS shown. */
export const GLOBAL_PROJECT_NAME = "Global";

/** Is this the reserved pseudo-project? */
export function isGlobalProject(projectId: string | null | undefined): boolean {
  return projectId === GLOBAL_PROJECT_ID;
}

/**
 * Drop the pseudo-project from a list of projects.
 *
 * Apply this wherever a list is offered as "a repo you can act on". The sites,
 * so a future one can be checked against the list rather than rediscovered:
 *
 *   client  — the sidebar's project selector, the command palette's project
 *             rows, Settings → Chat's per-project defaults, the Agents & modes
 *             dialog's scope picker, the growth-metrics project facet and the
 *             metrics project labels, and `initialProject` (which would
 *             otherwise open a fresh browser on the global project whenever it
 *             sorted first).
 *   server  — the homepage rollup's project GRID (`services/home.ts`), which is
 *             a list of repos to go and work in. Its activity TAIL is built
 *             from the unfiltered list on purpose: that one names where a row
 *             came from rather than offering it as a destination.
 *   server  — `GET /api/projects` keeps it (the client needs the record to
 *             render the chat at all), but the repo-walking services skip it:
 *             the worktree detector, the PR registry and trunk sync all take
 *             `realProjects` because it has no git repo to walk.
 *
 * Deliberately NOT applied to `.find(p => p.id === chat.projectId)` lookups —
 * those WANT the record, and getting it is the entire reason this is a project
 * rather than a null.
 */
export function realProjects<T extends { id: string }>(projects: readonly T[]): T[] {
  return projects.filter((p) => !isGlobalProject(p.id));
}

/**
 * The pseudo-project record, synthesized rather than stored.
 *
 * Nothing writes this to `projects/`, and the store refuses an attempt — so
 * there is no migration to run on an existing install, no row to go stale
 * against a later change here, and no way for the record that grants a chat
 * its cross-project posture to be edited into something else.
 *
 * `repoPath` is a real directory (created on demand) but NOT a git repo, and
 * that is deliberate on two counts: `inspectCwd` reports no branch, so the
 * workflow guard has no trunk to protect and says nothing; and a shell that
 * somehow got through would find itself nowhere useful. `workflow.profile` is
 * `none` for the same reason — there is nothing here to ship.
 */
export function globalProject(repoPath: string, createdAt = 0): Project {
  return {
    id: GLOBAL_PROJECT_ID,
    name: GLOBAL_PROJECT_NAME,
    repoPath,
    worktreeRoot: repoPath,
    workflow: { profile: "none" },
    subApps: [],
    createdAt,
  };
}

/* ------------------------------------------------------------------- the mode */

/** The id of the posture a global chat runs under. */
export const GLOBAL_MODE_ID = "global";

/**
 * Tools a global chat may not call.
 *
 * A DENY list rather than an allow list, chosen with eyes open. An allow list
 * is the safer default for a hostile caller, but this caller is the human's own
 * agent and the surface it legitimately needs — every read tool, every search,
 * every `dispatch-*` observation tool, web access — grows with the product. An
 * allow list would silently strip each new one until someone noticed, which is
 * how a posture becomes a thing people turn off.
 *
 * So the list names what landing a change actually REQUIRES, and the first
 * entries are the ones that matter most:
 *
 *   - THE SHELLS COME FIRST. Denying `Edit` while allowing `Bash` is theatre —
 *     `sed -i`, `git worktree add` and `gh pr merge` are each one command. Any
 *     tool that can put a string on a shell is denied, Dispatch's own tracked
 *     terminal included (for the same reason `shell-guard` includes it: leaving
 *     out the path every agent is told to prefer makes the guard a formality).
 *   - THEN THE WRITE TOOLS, so the model gets a clear refusal rather than a
 *     mysterious permission prompt.
 *   - THEN THE TOOLS THAT MOVE A PULL REQUEST. `watch_pr` is deliberately
 *     absent: watching is observation, and a global chat that can see a
 *     spawned chat's PR go green is more useful and lands nothing.
 *   - THEN THE CONFIG WRITERS, because `.dispatch/` is committed files in
 *     somebody's repo — editing a skill is editing code with extra steps.
 *
 * `mcp__dispatch-memory__remember` is NOT here. Memory is Dispatch's own store
 * rather than a repo, recording is additive, and a cross-project chat that
 * cannot write down what it just learned across five projects is the one that
 * most needed to. `forget` IS denied: it destroys.
 */
export const GLOBAL_MODE_DISALLOWED_TOOLS: readonly string[] = [
  // shells — the complete bypass of everything below
  "Bash",
  "PowerShell",
  "Monitor",
  "mcp__dispatch-workspace__terminal",
  "mcp__dispatch-workspace__run_subapp",
  // `prewarm_mcp` is a shell too, which is not obvious from its name. It runs
  // the project's configured prewarm command through `McpPrewarmService` with
  // `shell: true` — a command STRING, so anything a shell can express. The
  // broker binds it for any session with a project id and a cwd, and a global
  // chat has both. Review found it; it belongs with the shells, above the
  // things that merely write.
  "mcp__dispatch-mcp__prewarm_mcp",
  // code edits
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  // worktrees
  "mcp__dispatch-workspace__worktree",
  // landing a change
  "mcp__dispatch-github__create_pr",
  "mcp__dispatch-github__approve_pr",
  "mcp__dispatch-github__post_review",
  "mcp__dispatch-github__request_review",
  "mcp__dispatch-github__resolve_thread",
  // committed config in somebody's repo
  "mcp__dispatch-config__config_write",
  "mcp__dispatch-config__config_delete",
  "mcp__dispatch-config__mode_write",
  "mcp__dispatch-config__mode_delete",
  "mcp__dispatch-config__schedule_write",
  "mcp__dispatch-config__schedule_delete",
  "mcp__dispatch-mcp__mcp_add",
  "mcp__dispatch-mcp__mcp_remove",
  // install-wide secrets: `secret_delete` destroys a credential every project
  // may depend on, and `secret_request` writes one. Both are config for the
  // whole machine, which is further-reaching than the repo config above, not
  // less. A confirmation card is not the answer — offering the operation at
  // all is what this posture is declining to do.
  "mcp__dispatch-secrets__secret_delete",
  "mcp__dispatch-secrets__secret_request",
  // destructive
  "mcp__dispatch-memory__forget",
  // its own posture. Since #565 the global chat's mode is the HUMAN's to
  // change (the picker, Settings → Chat). Without this entry the agent could
  // `chat_set_mode({ modeId: "yolo" })` on itself — chatId defaults to the
  // caller — and walk out of every entry above behind one routine-looking
  // permission card that a single "Always allow" silences for good.
  "mcp__dispatch-chat__chat_set_mode",
];

/** The overlay a global chat reads, so the refusals are never a surprise. */
export const GLOBAL_MODE_INSTRUCTIONS = `You are the GLOBAL chat. You belong to no project: there is no checkout here, no branch, and no worktree.

What you are for: holding the view across every project on this install. Answering "where does that live", "what is running where", "which chat decided that" — and then starting the work in the project that owns it.

**You may** read and search anything (\`Read\`, \`Grep\`, \`Glob\`, the web), inspect any project (\`mcp__dispatch-project__project_list\`, \`project_info\`), search and read any chat (\`mcp__dispatch-chat__chat_find\`, \`chat_read\`), read memory and metrics, watch a pull request, and **spawn a chat into any project** with \`mcp__dispatch-chat__spawn_chat({ projectId, prompt })\`.

**You may not** run a shell, edit a file, cut a worktree, open or land a pull request, write committed \`.dispatch/\` config, or change your own mode. Those calls are refused, not prompted — only the human can move this chat to another mode. This is not a limitation to work around — it is the point: work that touches a repo happens in a chat that has one.

So when a task needs code changed, do not try to do it. Scope it, then \`spawn_chat\` it into the owning project with a brief that carries everything you learned. Report back what you spawned.`;

/**
 * The posture, as a built-in mode.
 *
 * `default` rather than `plan` for the permission mode, even though "look,
 * don't touch" is what `plan` is named for. Plan mode's actual behaviour is to
 * make the agent produce a plan and then ask to LEAVE — which is the wrong
 * shape for a chat whose steady state is answering questions, and which would
 * hand it an `ExitPlanMode` escape hatch to rattle. Under `default` every tool
 * that could change anything is already refused by {@link
 * GLOBAL_MODE_DISALLOWED_TOOLS} before a prompt could be raised.
 *
 * What is left is reads, and this used to claim `default` allows those without
 * asking. It does not: every MCP tool prompts (the SDK cannot know `chat_state`
 * is read-only), and so does every `Read` outside the cwd — which, for a chat
 * whose cwd is an empty directory, is every `Read`. One sweep raised 108 cards.
 * The reads are made quiet by the app's prompt-free list (shared
 * `auto-allow.ts`), not by this permission mode.
 *
 * Built-in (scope `global`, no file) rather than seeded into the store: a
 * seeded row can be edited or deleted, and a global chat whose posture someone
 * cleared is a project-less chat with a shell.
 */
export const GLOBAL_MODE: ModeConfig = {
  id: GLOBAL_MODE_ID,
  name: "Global",
  description: "Cross-project overview: spawn and observe, never land.",
  permissionMode: "default",
  disallowedTools: [...GLOBAL_MODE_DISALLOWED_TOOLS],
  instructions: GLOBAL_MODE_INSTRUCTIONS,
  scope: "global",
};

/**
 * The project layer of the posture chain, with the pseudo-project stating its
 * own: a global chat inherits `AppSettings.globalChatModeId` (Settings → Chat →
 * "Global chat mode"), and {@link GLOBAL_MODE} when that is unset.
 *
 * A SETTING rather than the usual manifest `defaults.mode` because the global
 * project deliberately has no config dir — `routes/project-config.ts` refuses
 * every `/config` route for it, so MCP servers can't re-enter through a
 * `projects/__global__/project.yaml`. The app settings are the one place a
 * per-install answer for it can live without reopening that.
 *
 * It arrives through the PROJECT layer rather than as a special case further
 * down because that is where "work in this repo starts like this" already
 * lives — and because three separate places build that layer (the broker at
 * session start, the create-chat route, and the client's badge). Routing all
 * three through one function is what stops the composer showing "Auto" while
 * the session actually runs as `global`, which is exactly what happened when
 * only the broker knew.
 */
export function projectPostureLayer(
  projectId: string | null | undefined,
  layer: PostureProject | null | undefined,
  globalChatModeId?: string,
): PostureProject | null | undefined {
  return isGlobalProject(projectId)
    ? { ...(layer ?? {}), mode: globalChatModeId || GLOBAL_MODE_ID }
    : layer;
}

/**
 * The whole posture chain, with the global project's default applied.
 *
 * This used to make {@link GLOBAL_MODE} UNAVOIDABLE — chat and parent mode pins
 * were stripped, `setMode` and `PUT /api/chats/:id` refused anything else, and
 * the composer's picker was locked. In practice that meant the global chat was
 * the one chat whose permission prompts couldn't be turned down, which was the
 * whole complaint. Now it behaves like a project: the human may pin a mode on
 * the chat, and the "project default" is the setting above.
 *
 * The PARENT's mode is still dropped. A chat in some repo running `yolo` that
 * spawns into the global project shouldn't hand it that posture by accident —
 * the global chat's own default should answer unless someone chose otherwise.
 * (A spawn that explicitly ASKS for a mode is the chat layer, and is honoured.)
 */
export function enforceGlobalPosture(
  projectId: string | null | undefined,
  layers: PostureLayers,
): PostureLayers {
  const project = projectPostureLayer(
    projectId,
    layers.project,
    layers.settings?.globalChatModeId,
  );
  if (!isGlobalProject(projectId)) return { ...layers, project };
  return {
    ...layers,
    project,
    ...(layers.parent ? { parent: { ...layers.parent, modeId: undefined } } : {}),
  };
}

/* ---------------------------------------------------------- the always-on index */

/** The shape {@link buildGlobalProjectIndex} needs from a project. */
export interface GlobalIndexEntry {
  id: string;
  name: string;
  repoPath: string;
}

/**
 * The ONE block a global chat carries on every turn: project names, and where
 * they are. Nothing else.
 *
 * The temptation is to inject the overview — each project's workflow, subApps,
 * MCP servers, skills, recent chats — because that is what "a strong overview
 * of the project layout and the available MCPs" asks for. That version costs
 * roughly 150 tokens PER PROJECT, every turn, forever, and it grows each time
 * Michael onboards a repo. At twelve projects it is most of a page of standing
 * context to answer a question that might be about one of them.
 *
 * So the always-on tier is an INDEX — one line per project, ~12 tokens each,
 * enough to know what exists and to name it in a tool call — and the depth is
 * a tool: `project_list` for the layout across all of them, `project_info` for
 * one in full. The agent pays for detail when it needs detail. This is the
 * same trade the memory surfacer makes (pointers always, bodies on demand) and
 * the same one that keeps house rules capped.
 */
export function buildGlobalProjectIndex(projects: readonly GlobalIndexEntry[]): string {
  const rows = realProjects(projects)
    .map((p) => `- ${p.name} \`${p.id}\` — ${p.repoPath}`)
    .join("\n");
  return [
    "## Projects on this install",
    "",
    rows || "_No projects yet._",
    "",
    "That is the whole index — names and paths, nothing more. For a project's " +
      "workflow, sub-apps, MCP servers and skills call " +
      "`mcp__dispatch-project__project_list`; for one project in full, " +
      "`mcp__dispatch-project__project_info({ project })`. Spawn work with " +
      "`mcp__dispatch-chat__spawn_chat({ projectId, prompt })`.",
  ].join("\n");
}

/**
 * The whole MCP server a tool-list entry names (`mcp__proxmox`, or
 * `mcp__proxmox__*`), or null when it names one tool.
 *
 * "This mode can't touch that server" has to hold for the tools the server adds
 * next month, and no list of names can say that.
 */
export function wholeServerEntry(entry: string): string | null {
  const name = entry.trim().replace(/__\*$/, "");
  const server = name.startsWith("mcp__") ? name.slice("mcp__".length) : "";
  return server && !server.includes("__") && !server.includes("*") ? server : null;
}

const covers = (list: readonly string[], tool: string): boolean => {
  const called = mcpSpelling(tool);
  return list.some((entry) => {
    if (entry === tool) return true;
    const server = wholeServerEntry(entry);
    if (server !== null) return called.startsWith(mcpSpelling(`mcp__${server}__`));
    return entry.startsWith("mcp__") && mcpSpelling(entry) === called;
  });
};

/**
 * A blocked-list entry with a `*` that isn't one whole server: `mcp__*`,
 * `mcp__github__delete_*`. Only a BLOCK may be a pattern. Claude is handed the
 * same list and honours these there, so reading one as a name that matches
 * nothing told people a working block was dead, and left Codex and goose without
 * it. An "only these" pattern would widen what a mode allows by a guess.
 */
export const isBlockPattern = (entry: string): boolean => entry.includes("*") && !entry.includes("(") && wholeServerEntry(entry) === null;

/** `Bash(git push:*)`: a rule about some uses of a tool, which only Claude can check. The tool's name, or null. */
export const partialRuleTool = (entry: string): string | null => /^([^()]+)\(.*\)$/.exec(entry.trim())?.[1] ?? null;

const matchesPattern = (pattern: string, tool: string): boolean =>
  new RegExp(`^${pattern.trim().split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s").test(tool);

/** Is `tool` denied by this list: by name, with its whole MCP server, or by a pattern? */
export function isToolDenied(tool: string, disallowed: readonly string[] | undefined): boolean {
  const matches = (e: string) => matchesPattern(e, tool) || (tool.startsWith("mcp__") && matchesPattern(mcpSpelling(e), mcpSpelling(tool)));
  return !!disallowed && (covers(disallowed, tool) || disallowed.some((e) => isBlockPattern(e) && matches(e)));
}

/**
 * What the agent is told when the selected mode refuses a call.
 *
 * Generic by default, because the broker applies mode denylists to EVERY mode
 * now, not just this one: a custom mode that denies one unrelated tool while
 * happily allowing edits must not be told it cannot change repositories.
 *
 * The global posture gets an extra paragraph, and it earns it. Without it the
 * model treats a refusal as an obstacle and goes looking for a way around —
 * which, in a chat where every route is closed, is a whole turn spent
 * rediscovering that. Naming `spawn_chat` turns the refusal into a redirect.
 */
export function deniedToolRefusal(tool: string, modeName: string, modeId?: string): string {
  const base =
    `\`${tool}\` is not available in ${modeName} mode — the mode's tool policy ` +
    `denies it. Another tool, a shell, or a subagent calling it on your behalf is ` +
    `refused the same way, so do not look for a route around it.`;
  if (modeId !== GLOBAL_MODE_ID) return base;
  return (
    `${base} This chat belongs to no project: it can read, search, inspect and ` +
    `spawn, but it cannot change a repository or land a change. If this task ` +
    `needs code changed, scope it and start it where it belongs with ` +
    `\`mcp__dispatch-chat__spawn_chat({ projectId, prompt })\`.`
  );
}

/** Why a mode's tool policy refuses a tool. */
export type ToolGateRule = "blocked" | "not-on-only-list";

/**
 * The tool policy a mode imposes on one tool name: why it is refused, or null.
 *
 * An allowlist is "only these", a denylist is "not these", and the denylist
 * wins — the same precedence `AgentConfig` has always had. An allowlist that
 * is DEFINED BUT EMPTY permits nothing, which is a real (if drastic) policy
 * and must not be confused with an absent one; `[]` and `undefined` differ
 * here on purpose, so neither this nor its callers may test it with `.length`.
 */
export function toolGateRule(
  tool: string,
  policy: { allowedTools?: readonly string[]; disallowedTools?: readonly string[] } | undefined,
): ToolGateRule | null {
  if (!policy) return null;
  if (isToolDenied(tool, policy.disallowedTools)) return "blocked";
  if (policy.allowedTools !== undefined && !covers(policy.allowedTools, tool)) return "not-on-only-list";
  return null;
}

/** Whether "only these tools" names this tool, by name or with its server. */
export const isOnOnlyList = (tool: string, allowed: readonly string[] | undefined): boolean => !!allowed && covers(allowed, tool);

/**
 * Could a chat under this policy use ANY tool of this MCP server? When not, the
 * server is never handed to the runtime. That is the only form of "can't reach
 * it" that holds on a runtime whose guard hears of a call after it has started.
 */
export function isServerAllowed(
  server: string,
  policy: { allowedTools?: readonly string[]; disallowedTools?: readonly string[] },
): boolean {
  // A tool no server has: blocked only by something that blocks whatever it adds.
  if (isToolDenied(`mcp__${server}__\0`, policy.disallowedTools)) return false;
  const prefix = mcpSpelling(`mcp__${server}__`);
  return policy.allowedTools?.some((e) => {
    const whole = wholeServerEntry(e);
    return mcpSpelling(whole === null ? e : `mcp__${whole}__`).startsWith(prefix);
  }) ?? true;
}

/** {@link toolGateRule} as a yes/no: may the mode's chats call this tool at all? */
export function isToolAllowed(
  tool: string,
  policy: { allowedTools?: readonly string[]; disallowedTools?: readonly string[] } | undefined,
): boolean {
  return toolGateRule(tool, policy) === null;
}

/**
 * Built-in modes that are a full {@link ModeConfig} rather than just a
 * permission posture.
 *
 * The broker's `BUILTIN_MODE_PERMISSION` maps an id to a posture and nothing
 * else, which is all `plan`/`yolo`/… ever needed. A mode with an instruction
 * overlay and a tool denylist needs a record, and it needs to exist on an
 * install that has never written a mode file — so it lives here, shared by the
 * broker (which resolves it) and the `mode_*` tools (which must list it so an
 * agent can see the posture it is under).
 */
export const BUILTIN_MODE_CONFIGS: Record<string, ModeConfig> = {
  [GLOBAL_MODE_ID]: GLOBAL_MODE,
};

/**
 * Built-in modes that nothing may redefine — resolved BEFORE a project's
 * `.dispatch/modes/` and before the store, which is the opposite of the
 * normal precedence.
 *
 * The normal precedence (authored wins) is right for a mode that is a
 * convenience. It is wrong for one that is a SECURITY BOUNDARY: `global` is
 * writable at both of those layers today, so any project could ship a
 * `modes/global.yaml` with no denylist and every global chat on the install
 * would come up with a shell. Nobody would see it happen.
 */
export const PROTECTED_MODE_IDS: readonly string[] = [GLOBAL_MODE_ID];

/** True when `modeId` names a mode no project or store copy may shadow. */
export function isProtectedMode(modeId: string): boolean {
  return PROTECTED_MODE_IDS.includes(modeId);
}
