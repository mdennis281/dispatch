/**
 * Self-contained `.dispatch/` project config — schemas + types.
 *
 * A managed repo may carry a committable `.dispatch/` directory at its
 * root that is the SOURCE OF TRUTH for its authored Dispatch config
 * (custom commands, instructions, sub-apps, MCP servers, agents, modes, memory).
 * Dispatch discovers it, validates it, and normalizes it into the shape
 * below; `.data` then keeps only runtime state.
 *
 * Two layers live here:
 *   - the raw MANIFEST (`project.yaml`) as authored on disk, and
 *   - the normalized in-memory {@link ProjectConfig} the server exposes + later
 *     phases consume (mapped onto the existing store shapes where they exist:
 *     {@link SubAppSchema}, {@link McpServerConfigSchema}, {@link AgentConfigSchema}).
 *
 * Zod is the single source of truth; every TS type is `z.infer`-ed from its
 * schema so validation and typing can never drift.
 */
import * as z from "zod";
import {
  EffortSchema,
  HarnessKindSchema,
  McpLocationSchema,
  McpServerConfigSchema,
  PermissionModeSchema,
  ShellTranscriptFilterSchema,
} from "./common.js";
import { SubAppSchema, AgentConfigSchema } from "./domain.js";
import { WorkflowConfigSchema } from "./workflow.js";
import { TerminalBackendRefSchema, TerminalLocationsSchema } from "./terminal-backend.js";
import { IssueConfigSchema } from "./issues.js";
import { ProjectAgentContextSchema } from "./agent-context.js";
import { ProjectRetentionSchema } from "./retention.js";
import { SidebarLayoutSchema } from "./sidebar-layout.js";
import { ScheduleSchema } from "./schedules.js";

/* ------------------------------------------------------------ dir defaults */

/** The config directory name at the managed repo root. */
export const CONFIG_DIR_NAME = ".dispatch";
/**
 * The pre-rename config directory name. Still honoured when a repo has no
 * `.dispatch/` yet, so a checkout that predates the rename keeps working
 * untouched — nothing here ever writes to it. Drop this (and
 * {@link CONFIG_DIR_NAMES}) once every managed repo has committed a `.dispatch/`.
 */
export const LEGACY_CONFIG_DIR_NAME = ".claude-manager";
/** Config dir names in resolution order — current first, legacy last. */
export const CONFIG_DIR_NAMES = [CONFIG_DIR_NAME, LEGACY_CONFIG_DIR_NAME] as const;
/** The manifest filename within {@link CONFIG_DIR_NAME}. */
export const MANIFEST_FILE = "project.yaml";

/** Extension for an exported config archive (a zip of {@link CONFIG_DIR_NAME}). */
export const ARCHIVE_EXT = ".dispatch";
/**
 * The pre-rename archive extension. Import still accepts it — the format never
 * changed, only its name, and an archive exported before the rename is a plain
 * zip that unpacks identically. Only export stopped producing it.
 */
export const LEGACY_ARCHIVE_EXT = ".cm";
/** Archive extensions a file picker should offer, current first. */
export const ARCHIVE_EXTS = [ARCHIVE_EXT, LEGACY_ARCHIVE_EXT] as const;
/** Default sub-directory names (overridable via the manifest's dir fields). */
export const DEFAULT_INSTRUCTIONS_DIR = "instructions";
export const DEFAULT_AGENTS_DIR = "agents";
export const DEFAULT_MODES_DIR = "modes";
export const DEFAULT_MEMORY_DIR = "memory";
export const DEFAULT_SKILLS_DIR = "skills";

// WHERE the config dir lives (repo vs the install's own config root) is
// {@link ProjectConfigLocationSchema}. It is defined in `common.ts` — the leaf
// module — because `domain.ts` needs it for `Project.configLocation` and already
// imports from here in the other direction. Re-exported so the whole "what is a
// project's config dir" vocabulary stays importable from one place.
export {
  ProjectConfigLocationSchema,
  DEFAULT_CONFIG_LOCATION,
  type ProjectConfigLocation,
} from "./common.js";

/* =============================================================== manifest */

/**
 * One instruction entry in the manifest: either a `file` reference (resolved
 * relative to the instructions dir / config dir) or inline `text`. Concatenated
 * (in order) into the project's system-prompt append.
 */
export const ManifestInstructionSchema = z.union([
  z.object({ file: z.string() }),
  z.object({ text: z.string() }),
]);
export type ManifestInstruction = z.infer<typeof ManifestInstructionSchema>;

/**
 * A sub-app as authored in the manifest. Uses `cwd`/`docker` (friendlier
 * authoring names) which normalize onto the store {@link SubAppSchema}'s
 * `path`/`dockerCompose`.
 */
export const ManifestSubAppSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Path relative to the repo root (maps to SubApp.path). */
  cwd: z.string(),
  install: z.string().optional(),
  dev: z.string().optional(),
  build: z.string().optional(),
  test: z.string().optional(),
  ports: z.array(z.number().int()).optional(),
  /** Extra env for the dev process; `{port}`/`{portN}` placeholders are
   *  substituted from the allocated ports (maps to SubApp.env). */
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(),
  /** docker-compose file (maps to SubApp.dockerCompose). */
  docker: z.string().optional(),
});
export type ManifestSubApp = z.infer<typeof ManifestSubAppSchema>;

/** A stdio MCP transport (spawns a subprocess). */
export const ManifestMcpStdioTransportSchema = z.object({
  type: z.literal("stdio"),
  command: z.string(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  /**
   * Pin the working directory. Omit it — the default (the chat's worktree, else
   * the repo root) is what gives each worktree its own server. Setting this puts
   * every chat in the project back on one directory.
   */
  cwd: z.string().optional(),
});

/** An HTTP/SSE MCP transport (connects to a URL). */
export const ManifestMcpHttpTransportSchema = z.object({
  type: z.enum(["http", "sse"]),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
});

/** A manifest MCP transport (stdio | http | sse). */
export const ManifestMcpTransportSchema = z.union([
  ManifestMcpStdioTransportSchema,
  ManifestMcpHttpTransportSchema,
]);
export type ManifestMcpTransport = z.infer<typeof ManifestMcpTransportSchema>;

/** A named MCP server in the manifest (normalizes into a keyed record). */
export const ManifestMcpServerSchema = z.object({
  name: z.string(),
  transport: ManifestMcpTransportSchema,
  /**
   * How many ports to LEASE per checkout for this server, substituted into the
   * transport as `{mcpPort}` / `{mcpPortN}`. This is the answer to "two chats
   * in two worktrees both start this server and fight over one port": write the
   * placeholder instead of a number and each checkout gets its own, stable
   * across restarts. See `mcp-ports.ts`.
   */
  ports: z.number().int().min(1).max(8).optional(),
  /** Inclusive [min, max] band to lease from. Defaults to 5400-5499. */
  portRange: z.tuple([z.number().int(), z.number().int()]).optional(),
  /**
   * Command run in a newly created worktree to warm this server up (typically
   * booting the dev server it fronts). Best-effort — never fails the worktree.
   */
  prewarm: z.string().optional(),
  /**
   * Which machine a STDIO server runs on: `local` (the default), `terminal`
   * (wherever the chat's terminals run), or a terminal backend id. See
   * `McpLocationSchema`. The command runs there exactly as written.
   */
  location: McpLocationSchema.optional(),
});
export type ManifestMcpServer = z.infer<typeof ManifestMcpServerSchema>;


/* --------------------------------------------------------- mcp enablement */

/**
 * `mcpEnabled` — per-server on/off pins, by server name.
 *
 * Spelled identically in `.dispatch/project.yaml` and in the app's own settings
 * (`AppSettings.mcpEnabled`), which is what lets one resolver read both (see
 * `mcp-enablement.ts`). Deliberately SEPARATE from `mcpServers`: that key says
 * which servers this repo declares, while this one says which servers actually
 * run — a set that also covers the bundled browser pair, which has no entry
 * under `mcpServers` to hang a flag off.
 *
 *   mcpEnabled:
 *     playwright: false     # not in this repo, however the auto-gate votes
 *     chrome-devtools: true # yes here, even though nothing declares a url
 *
 * An ABSENT name is not `false`: it means "inherit", which is the whole reason
 * this is a map and not a list of disabled names.
 */
export const McpEnabledMapSchema = z.record(z.string(), z.boolean());
export type McpEnabledMap = z.infer<typeof McpEnabledMapSchema>;

/* ------------------------------------------------------------ browser MCP */

/** The browser MCP servers Dispatch ships with, by config name. */
export const BROWSER_MCP_SERVERS = ["playwright", "chrome-devtools"] as const;
export type BrowserMcpServer = (typeof BROWSER_MCP_SERVERS)[number];

/**
 * Which bundled browser servers a project gets, and how they drive the browser.
 *
 * These are not ordinary `mcpServers` entries. They ship INSIDE Dispatch — real
 * dependencies of the server package, spawned with `node` — so a project opts in
 * with a word instead of pasting an `npx` command that would download a package
 * mid-task and, on Windows, fail to spawn at all (a `.cmd` shim needs a shell;
 * see `needsShell` in tools/app/build-payload.mjs for the same bug in publish).
 * Assembled in `services/mcp/browser-mcp.ts`.
 *
 * Accepted spellings in `.dispatch/project.yaml`:
 *
 *   browser: off                       # never inject one
 *   browser: [playwright]              # exactly these, gate ignored
 *   browser:                           # long form, for viewport / headed
 *     servers: [playwright, chrome-devtools]
 *     headless: false
 */
export const BrowserMcpConfigSchema = z.object({
  /**
   * `auto` — inject BOTH, but only for a project declaring a sub-app with a
   * `url`, i.e. one that actually has something to look at. A backend-only repo
   * pays no context for tools it can't use. An explicit list skips that gate.
   */
  servers: z
    .union([z.literal("auto"), z.literal("off"), z.array(z.enum(BROWSER_MCP_SERVERS))])
    .default("auto"),
  /* NOTE: whatever this key says is the DEFAULT, not the last word. An
     `mcpEnabled` pin (see {@link McpEnabledMapSchema}) overrides it at either
     scope — that is how a repo with no web sub-app gets a browser at all, since
     `auto` would never offer it one. */
  /**
   * Headless by default, which is NEITHER package's own default — both launch
   * headed. On a box running several agents in parallel that means windows
   * stealing focus every time one looks at something, and on a headless server
   * it means the tool just fails.
   */
  headless: z.boolean().default(true),
  /**
   * Which browser playwright drives. Defaults to the SYSTEM Chrome, not the
   * bundled Chromium that is playwright's own default, because the bundled one
   * is version-pinned to the `@playwright/mcp` release and is simply absent
   * until someone runs `playwright install` — the first tool call then fails
   * with "Browser chrome-for-testing is not installed". Verified: a machine with
   * five cached Chromium builds still lacked the pinned one.
   *
   * System Chrome needs no download, and chrome-devtools-mcp requires it
   * anyway, so this makes the whole feature work out of the box on one browser.
   * The other values all require `playwright install <engine>` first.
   */
  engine: z.enum(["chrome", "chromium", "firefox", "webkit", "msedge"]).default("chrome"),
  /** `WIDTHxHEIGHT`, applied to both so their screenshots are comparable. */
  viewport: z
    .string()
    .regex(/^\d+x\d+$/, 'viewport must look like "1280x800"')
    .default("1280x800"),
  /**
   * Where the two browser servers run — see `McpLocationSchema`. Default
   * `terminal`: a chat whose terminals run on another machine drives a
   * browser on THAT machine, where the dev server it started answers on
   * `localhost` (Michael's call, 2026-10-31). Falls back to local only when
   * that location cannot host processes at all; a chat's `mcpLocations` entry
   * for `playwright` / `chrome-devtools` overrides it per server.
   */
  location: McpLocationSchema.default("terminal"),
  /**
   * Let the human watch (and take over) the agent's browser from a Dispatch
   * pane. On by default. When on, the shim that fronts each server opens one
   * extra LOOPBACK `--remote-debugging-port` beside the server's own pipe —
   * the agent's tools, flags and browser are otherwise untouched. `false`
   * keeps that port closed entirely. Only Chromium-family engines have one;
   * see `browser-preview.ts`.
   */
  preview: z.boolean().default(true),
});
export type BrowserMcpConfig = z.infer<typeof BrowserMcpConfigSchema>;

/**
 * Manifest spelling: both shorthands normalize into the object above so
 * everything downstream reads one shape.
 *
 * `browser: off` needs the boolean arm because YAML 1.1 — which js-yaml still
 * implements — resolves a bare `off`/`no` to boolean FALSE before any schema
 * sees it. Without that arm the most natural way to write "don't" would fail
 * validation with a type error about a boolean the author never typed.
 */
export const ManifestBrowserSchema = z.preprocess(
  (v: unknown) =>
    v === false || v === "off"
      ? { servers: "off" }
      : v === true
        ? { servers: "auto" }
        : Array.isArray(v)
          ? { servers: v }
          : v,
  BrowserMcpConfigSchema,
);
/**
 * Default session posture for chats started under this project.
 *
 * Every key is one layer of the chat → project → app → built-in chain that
 * `resolveChatPosture` (shared/chat-posture.ts) walks, and every key is
 * optional because ABSENT means "inherit from the app". None of them is
 * mirrored into the stored `Project` record: the config service is the only
 * reader, so a project's posture is whatever its manifest says and nothing else.
 */
export const ManifestDefaultsSchema = z.object({
  /**
   * The runtime new chats in this project start on. Lives here rather than in
   * the per-instance `.data` row it used to occupy, because "this repo runs on
   * Codex" is a statement about the repo: it should travel with a checkout and
   * agree between the stable and dev instances, which the `.data` row never did.
   */
  harness: HarnessKindSchema.optional(),
  mode: z.string().optional(),
  effort: EffortSchema.optional(),
  /**
   * A model id for the provider this project resolves to (`harness` above, else
   * the app default). Skipped, not carried, when a chat lands on another
   * provider — a model id is only meaningful inside one catalogue.
   */
  model: z.string().optional(),
  /**
   * Whether chats in this project show the context Dispatch attaches on the
   * human's behalf (surfaced memories, repo snapshots) in the transcript.
   * Committed with the repo because it's a statement about how much this
   * project's work wants auditing — a chat can still override it either way,
   * and a chat that doesn't falls through to the app setting, then to off.
   */
  showInjectedContext: z.boolean().optional(),
  /** Transcript-shell categories enabled by default for chats in this project. */
  shellFilter: ShellTranscriptFilterSchema.optional(),
  /**
   * Where this project's managed terminals run: `local`, or the id of a
   * terminal backend a plugin registers. Unset is local. A chat can pin its
   * own (`Chat.terminalBackend`). Naming a backend that is not installed is
   * not an error here — the shell comes up local and says why.
   */
  terminalBackend: TerminalBackendRefSchema.optional(),
  /**
   * Locations the agent may pick PER TERMINAL (`local` and/or backend ids),
   * overriding the app's `terminalLocations` whole. `[]` switches the choice
   * off for this repo; unset inherits. See `resolveTerminalLocations`.
   */
  terminalLocations: TerminalLocationsSchema.optional(),
});
export type ManifestDefaults = z.infer<typeof ManifestDefaultsSchema>;

/**
 * This project's policy for `mcp__dispatch-chat__spawn_chat` — an agent starting
 * ANOTHER chat. Two questions, both the repo's to answer rather than whoever
 * happens to be at the keyboard, which is why this is committed:
 *
 * - `autoApprove` — may a spawn skip the human's approval prompt? Absent → the
 *   global setting decides, which defaults to asking.
 * - `maxDepth` — how deep may the chats it starts stack? Absent →
 *   {@link DEFAULT_SPAWN_MAX_DEPTH}.
 *
 * They sit together because they are the same statement about a codebase:
 * whether agents may fan themselves out unattended here, and how far.
 */
export const ManifestSpawnChatSchema = z.object({
  /**
   * Optional so a project can author `maxDepth` alone. Absent is NOT `false`:
   * `getSpawnAutoApprove` returns null for it, which is what lets the app
   * setting decide (see its docblock).
   */
  autoApprove: z.boolean().optional(),
  /**
   * How many levels of SPAWNED chat this project's sidebar may stack, counting
   * a top-level chat as 0. Absent → {@link DEFAULT_SPAWN_MAX_DEPTH}.
   *
   * The default of 1 is the shape the review workflow produces and the one the
   * sidebar was designed around: a chat, the chats it spawned, and each of
   * THOSE chats' PR reviewers. Reviewers are not counted against this — they
   * are spawned by the PR registry rather than by `spawn_chat`, so a child chat
   * that opens a pull request still gets its reviewer filed underneath it. What
   * the cap stops is a spawned chat spawning chats of its OWN, which is what
   * turned one branch into a flat run of twenty rows nobody could read.
   *
   * A NUMBER rather than a boolean because the constraint is soft on purpose:
   * deeper trees are a thing this project wants later, and raising this is the
   * whole of the opt-in.
   *
   * `0` is the one value that stops being about depth: it forbids `spawn_chat`
   * here outright, `detached` included. A project setting it is not asking for
   * flatter trees — it is asking for no agent-started chats — so the exemptions
   * that make a detached or cross-project spawn free at every other value are
   * checked BEHIND it (see `checkSpawnNesting`).
   */
  maxDepth: z.number().int().min(0).max(10).optional(),
});
export type ManifestSpawnChat = z.infer<typeof ManifestSpawnChatSchema>;

/**
 * The nesting depth a project gets when its manifest doesn't author one.
 *
 * Lives beside the schema rather than at the enforcement site because BOTH ends
 * read it — the server refuses the spawn, and the message it refuses with
 * quotes the number — and two literals would drift the moment one moved.
 */
export const DEFAULT_SPAWN_MAX_DEPTH = 1;

/**
 * The raw `.dispatch/project.yaml` manifest. All fields optional except
 * `name`. Unknown keys are rejected (strict) so a typo surfaces as a structured
 * error instead of silently dropping.
 */
export const ProjectManifestSchema = z.object({
  name: z.string(),
  worktreeRoot: z.string().optional(),
  /** Custom worktree command (maps to Project.worktreeCmd). */
  worktree: z.string().optional(),
  /** Custom ship command (maps to Project.shipCmd). */
  ship: z.string().optional(),
  /**
   * How change ships in this repo — the workflow PROFILE plus any per-field
   * overrides (see {@link WorkflowConfigSchema}). Absent → the rung is inferred
   * from whether a `ship` command is set, so pre-profile manifests keep working.
   */
  workflow: WorkflowConfigSchema.optional(),
  /** Per-project spawn-chat consent policy (see {@link ManifestSpawnChatSchema}). */
  spawnChat: ManifestSpawnChatSchema.optional(),
  /**
   * This repo's overrides for what rides on every turn — the house-rules cap and
   * mode, and how much durable memory surfaces (see
   * {@link ProjectAgentContextSchema}). Committed because it is a statement
   * about the repo: a codebase whose conventions genuinely need 3000 chars of
   * always-on guidance needs them on every machine, not just the one where
   * someone happened to raise the app setting.
   */
  agentContext: ProjectAgentContextSchema.optional(),
  /**
   * How many of this repo's chats the sidebar loads at a time
   * ({@link ProjectRetentionSchema}) — the one retention knob a project may set.
   *
   * Committed because chat VOLUME is a property of the repo: the project this
   * was built against holds 874 chats where its neighbour holds ten, and they
   * want different numbers on screen on every machine, not just the one where
   * someone edited app settings. The DELETION windows are deliberately absent —
   * see {@link ProjectRetentionSchema} for why a committed file an agent can
   * write must not be able to shorten the window on the only copy of a
   * transcript.
   */
  retention: ProjectRetentionSchema.optional(),
  /**
   * How the sidebar is arranged in this project, INSTEAD of the app's own layout
   * (see sidebar-layout.ts). Absent uses the app's.
   */
  sidebar: SidebarLayoutSchema.optional(),
  /** Issue-triggered chats (see {@link IssueConfigSchema}). Off unless authored. */
  issues: IssueConfigSchema.optional(),
  defaults: ManifestDefaultsSchema.optional(),
  instructions: z.array(ManifestInstructionSchema).optional(),
  subApps: z.array(ManifestSubAppSchema).optional(),
  mcpServers: z.array(ManifestMcpServerSchema).optional(),
  /** Per-server on/off overrides (see {@link McpEnabledMapSchema}). */
  mcpEnabled: McpEnabledMapSchema.optional(),
  /** Bundled browser MCP servers (see {@link ManifestBrowserSchema}). */
  browser: ManifestBrowserSchema.optional(),
  /** Dir override for memories (default `memory/`). */
  memory: z.string().optional(),
  /** Dir override for agents (default `agents/`). */
  agents: z.string().optional(),
  /** Dir override for modes (default `modes/`). */
  modes: z.string().optional(),
  /** Dir override for skills (default `skills/`). */
  skills: z.string().optional(),
  /** Dir override for instruction files (default `instructions/`). */
  instructionsDir: z.string().optional(),
});
export type ProjectManifest = z.infer<typeof ProjectManifestSchema>;

/* ============================================================ normalized */

/** One resolved instruction (a read file or inline text) in load order. */
export const NormalizedInstructionSchema = z.object({
  source: z.enum(["file", "text"]),
  /** The path AS AUTHORED in the manifest (for round-tripping it back). */
  file: z.string().optional(),
  /**
   * Where the file actually resolved to, config-dir-relative and
   * forward-slashed. `file` alone is ambiguous — the loader accepts it relative
   * to either the instructions dir or the config dir — so anything that opens or
   * deletes the file (the config UI) needs the resolved answer, not the guess.
   */
  rel: z.string().optional(),
  text: z.string(),
});
export type NormalizedInstruction = z.infer<typeof NormalizedInstructionSchema>;

/** Normalized default session posture. */
export const ProjectConfigDefaultsSchema = z.object({
  harness: HarnessKindSchema.optional(),
  mode: z.string().optional(),
  effort: EffortSchema.optional(),
  model: z.string().optional(),
  /** Project-level default for the transcript's injected-context disclosure. */
  showInjectedContext: z.boolean().optional(),
  shellFilter: ShellTranscriptFilterSchema.optional(),
  /** Project default terminal backend (`ManifestDefaultsSchema.terminalBackend`). */
  terminalBackend: TerminalBackendRefSchema.optional(),
  /** Per-terminal locations the agent may pick (`ManifestDefaultsSchema.terminalLocations`). */
  terminalLocations: TerminalLocationsSchema.optional(),
});
export type ProjectConfigDefaults = z.infer<typeof ProjectConfigDefaultsSchema>;

/**
 * A mode authored under `modes/*.yaml`. Richer than the store `ModeConfig` (it
 * also carries a description + tool gating), so it's its own type — later phases
 * map `permissionMode`/tools onto the SDK options when a chat selects it.
 */
export const ConfigModeSchema = z.object({
  /** Slug of the mode name (its stable identity within the project). */
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  permissionMode: PermissionModeSchema,
  allowedTools: z.array(z.string()).optional(),
  disallowedTools: z.array(z.string()).optional(),
  /** Tools that skip the prompt in this mode, ON TOP of the app's list. */
  autoAllowTools: z.array(z.string()).optional(),
  /**
   * Optional system-prompt overlay appended while the mode is selected — the
   * same field a `.data` mode carries. Without it a `.dispatch/modes/` mode
   * could only set a permission posture, so a "careful review" mode had no
   * way to say what careful means.
   */
  instructions: z.string().optional(),
  /** Relative source file (within the config dir), for round-tripping. */
  file: z.string().optional(),
});
export type ConfigMode = z.infer<typeof ConfigModeSchema>;

/**
 * A skill authored under `skills/`. Claude Code skills (a `SKILL.md` document
 * with `{ name, description }` frontmatter + a body of instructions, optionally
 * with supporting files) are the one config kind the Agent SDK has no direct
 * "source" option for: it only discovers `<cwd>/.claude/skills/`. So a config
 * skill is MATERIALIZED into the session cwd's `.claude/skills/` at launch (a
 * MERGE that never clobbers a skill the repo already ships) — `dir`/`path`/
 * `layout` describe the on-disk source for that copy.
 *
 * Two layouts are supported:
 *   - `skills/<dir>/SKILL.md` — a skill directory (SKILL.md + any supporting
 *     files); the whole dir is copied, and
 *   - flat `skills/<name>.md` — a single-file skill.
 */
export const SkillConfigSchema = z.object({
  /** Slug of the skill name (its stable identity within the project). */
  id: z.string(),
  /** Skill name — frontmatter `name`, else the dir / file base name. */
  name: z.string(),
  /** One-line description (frontmatter `description`), if any. */
  description: z.string().optional(),
  /** Directory name to materialize under `.claude/skills/` (never clobbered). */
  dir: z.string(),
  /** Absolute path to the SKILL.md source file (or the flat `<name>.md`). */
  path: z.string(),
  /** On-disk layout: a `<dir>/SKILL.md` skill dir, or a flat `<name>.md`. */
  layout: z.enum(["dir", "flat"]),
});
export type SkillConfig = z.infer<typeof SkillConfigSchema>;

/**
 * The normalized, in-memory project config the server loads from a managed
 * repo's `.dispatch/`. This is the shape the API exposes and phases 2-4
 * consume. Store shapes are reused where they exist ({@link SubAppSchema},
 * {@link McpServerConfigSchema}, {@link AgentConfigSchema}); `modes` is the
 * richer {@link ConfigModeSchema}.
 */
export const ProjectConfigSchema = z.object({
  /** Absolute path to the `.dispatch/` dir this was loaded from. */
  sourceDir: z.string(),
  /** Display name from the manifest. */
  name: z.string(),
  worktreeRoot: z.string().optional(),
  /** From manifest `worktree` (maps to Project.worktreeCmd). */
  worktreeCmd: z.string().optional(),
  /** From manifest `ship` (maps to Project.shipCmd). */
  shipCmd: z.string().optional(),
  /** From manifest `workflow` (maps to Project.workflow). */
  workflow: WorkflowConfigSchema.optional(),
  /** From manifest `spawnChat` — this project's spawn-consent override. */
  spawnChat: ManifestSpawnChatSchema.optional(),
  /** From manifest `agentContext` — this repo's always-on context overrides. */
  agentContext: ProjectAgentContextSchema.optional(),
  /** From manifest `retention` — this project's chat load cap. */
  retention: ProjectRetentionSchema.optional(),
  /** From manifest `sidebar` — replaces the app's layout (maps to Project.sidebar). */
  sidebar: SidebarLayoutSchema.optional(),
  /** From manifest `issues` — issue-triggered chats for this project. */
  issues: IssueConfigSchema.optional(),
  defaults: ProjectConfigDefaultsSchema.optional(),
  /** Resolved instructions in load order (files read + inline text). */
  instructions: z.array(NormalizedInstructionSchema).default([]),
  /** All instruction text concatenated → the system-prompt append body. */
  instructionsText: z.string().optional(),
  /** Sub-apps mapped onto the store SubApp shape. */
  subApps: z.array(SubAppSchema).default([]),
  /** MCP servers keyed by name (as the store + SDK consume them). */
  mcpServers: z.record(z.string(), McpServerConfigSchema).default({}),
  /**
   * From manifest `mcpEnabled` — this repo's per-server on/off pins, covering
   * bundled servers as well as declared ones. Empty ⇒ nothing pinned, so every
   * server falls through to the app layer and then to its own default.
   */
  mcpEnabled: McpEnabledMapSchema.default({}),
  /** Normalized browser-MCP block; absent → the `auto` default applies. */
  browser: BrowserMcpConfigSchema.optional(),
  /** Agents loaded from `agents/*.md` (mapped onto the store AgentConfig). */
  agents: z.array(AgentConfigSchema).default([]),
  /** Modes loaded from `modes/*.yaml`. */
  modes: z.array(ConfigModeSchema).default([]),
  /** Skills loaded from `skills/` — materialized into `<cwd>/.claude/skills/`. */
  skills: z.array(SkillConfigSchema).default([]),
  /**
   * Scheduled chats loaded from `schedules/*.md` (see schedules.ts). Optional
   * rather than defaulted so every hand-built config (tests, fixtures) that
   * predates it still type-checks; absent reads as none.
   */
  schedules: z.array(ScheduleSchema).optional(),
  /** Absolute resolved memory dir (the memory SOURCE OF TRUTH). */
  memoryDir: z.string(),
  /** Absolute resolved agents dir. */
  agentsDir: z.string(),
  /** Absolute resolved modes dir. */
  modesDir: z.string(),
  /** Absolute resolved skills dir. */
  skillsDir: z.string(),
  /** Absolute resolved instructions dir. */
  instructionsDir: z.string(),
  /** Absolute resolved schedules dir. Optional so a config built before it existed still parses. */
  schedulesDir: z.string().optional(),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

/* ------------------------------------------------------------ ui sections */

/**
 * The parts of a project's config the UI presents as separate sections — and the
 * vocabulary the config-authoring flow speaks. Shared rather than client-local
 * because the server composes a DIFFERENT briefing per section (where the file
 * goes, what shape it takes), so both ends have to agree on the names.
 *
 * `workflow`, `memory`, `agentContext`, `retention` and `sidebar` appear in the UI but
 * are not authorable here: all but memory have their own editors (they're
 * manifest keys, not files), and memory has its own view and is written by
 * agents through the memory tools.
 */
export const ConfigSectionSchema = z.enum([
  "workflow",
  "agentContext",
  "retention",
  "sidebar",
  "chat",
  "reviewer",
  "issues",
  "schedules",
  "secrets",
  "instructions",
  "agents",
  "modes",
  "skills",
  "personas",
  "mcp",
  "subApps",
  "memory",
]);
export type ConfigSection = z.infer<typeof ConfigSectionSchema>;

// "Which sections can an agent write for me?" used to live here as
// AUTHORABLE_SECTIONS. It moved to the agent-task catalog (agent-tasks.ts): a
// writable section is just a task whose id is `config:<section>`, so the two
// lists can no longer disagree. See `configTaskId`.

/** Where a load error originated (for surfacing in the UI, never a throw). */
export const ProjectConfigErrorScopeSchema = z.enum([
  "manifest",
  "instruction",
  "agent",
  "mode",
  "skill",
  "schedule",
  "io",
]);
export type ProjectConfigErrorScope = z.infer<typeof ProjectConfigErrorScopeSchema>;

/** One structured, non-fatal config error. */
export const ProjectConfigErrorSchema = z.object({
  scope: ProjectConfigErrorScopeSchema,
  /** Relative file (within the config dir) the error concerns, if applicable. */
  file: z.string().optional(),
  message: z.string(),
});
export type ProjectConfigError = z.infer<typeof ProjectConfigErrorSchema>;

/**
 * The result of loading a project's config: the source dir (null when the
 * project has no `.dispatch/` → back-compat fallback), the normalized
 * config (null when there's no dir OR the manifest was unparseable), and any
 * structured errors gathered along the way.
 */
export const ProjectConfigResultSchema = z.object({
  /** Absolute `.dispatch/` path, or null when the project has none. */
  sourceDir: z.string().nullable(),
  config: ProjectConfigSchema.nullable(),
  errors: z.array(ProjectConfigErrorSchema).default([]),
});
export type ProjectConfigResult = z.infer<typeof ProjectConfigResultSchema>;
