/**
 * What a {@link SessionBroker} is built from: its constructor options, and the
 * narrow slices of the config, plugin and inspection services it consumes.
 * Types only.
 */
import type { OwnerEnvFor } from "../owner-tags.js";
import type { McpPlacementService } from "../mcp/placement.js";
import type { PluginMcpDeclaration } from "../../plugins/contributions.js";
import type {
  Project,
  AgentConfig,
  ModeConfig,
  McpServerConfig,
  SkillConfig,
  ProjectConfig,
  SubApp,
  BrowserMcpConfig,
  ResolvedReviewAgent,
  BrowserPreviewStatus,
  PRRef,
} from "@dispatch/shared";
import type { ResolvedAgentContext, ProjectConfigDefaults } from "@dispatch/shared";
import type { Store } from "../../store/index.js";
import type { EventBus } from "../../bus.js";
import type { TerminalService } from "../terminal.js";
import type { TerminalBackendRegistry } from "../terminal-backends.js";
import type { MemoryService } from "../memory.js";
import type { MetricsService } from "../metrics.js";
import type { TokenLedger } from "../metrics-tokens.js";
import type { MemoryHistoryService } from "../memory-history.js";
import type {
  FindChatsQuery,
  FindChatsResult,
  InspectInstance,
  ProjectInfoQuery,
  ProjectInfoResult,
  ProjectListEntry,
  ReadChatQuery,
  ReadChatResult,
} from "../inspect.js";
import type { GitHubService, PrPollSnapshot } from "../github.js";
import type { ChatMessenger } from "../chat-messenger.js";
import type { AgentResources } from "../agent-resources.js";
import type { ChatWakes } from "../chat-wakes.js";
import type { ScheduleEditor } from "../schedule-editor.js";
import type { SpawnChatRequest, SpawnChatTarget, SpawnedChat } from "../mcp/spawn-chat-tool.js";
import type { SessionPrRegistry } from "./pr-bindings.js";
import type { RunnerService } from "../runner.js";
import type { WorktreeService } from "../worktree.js";
import type { PluginToolRegistry } from "../../plugins/tools.js";
import type { SecretsService } from "../secrets.js";
import type { SshKeysService } from "../ssh-keys/service.js";
import type { IssueService } from "../issues/service.js";
import type { ArtifactService } from "../artifacts.js";
import type { SecretRefresher } from "../secret-refresh.js";
import type { AuthoredConfigService } from "../authored-config.js";
import type { HouseRulesService } from "../house-rules.js";
import type { SlashCommandService } from "../slash-commands.js";
import type { HarnessLimitHit } from "../../harness/types.js";
import type { HarnessRegistry } from "../../harness/index.js";
import type { ProviderLogins } from "../provider-logins.js";
import type { ManagerMcpBridge } from "../mcp/manager-http.js";

/* ------------------------------------------------------------------ deps */

/** The subset of the SDK `query` signature the broker calls. */
/** Injectable seams (all default to the real implementations). */
export interface SessionBrokerDeps {
  genId?: () => string;
  now?: () => number;
  /** Teardown grace period. Production uses 5s; tests can exercise forced retirement quickly. */
  stopTimeoutMs?: number;
}

/**
 * The slice of {@link ProjectConfigService} the broker consumes: a managed
 * repo's self-contained `.dispatch/` config as the SOURCE OF TRUTH for
 * authored agents, modes, and custom instructions. Config-sourced agents/modes
 * take precedence over `.data`-defined ones (resolved config-first, store-
 * fallback), and the authored instructions are injected into the session's
 * system prompt. A minimal interface keeps the dependency one-way + stubbable.
 */
export interface BrokerProjectConfig {
  /** A config-sourced agent by id, or null when none is authored. */
  getAgent(id: string): AgentConfig | null;
  /** A config-sourced mode by id (mapped to the store shape), or null. */
  /** `only` names one project; without it, the first match across all of them. */
  getMode(id: string, only?: string): ModeConfig | null;
  /** A project's whole loaded config, for the `config_*` tools' project-scope
   *  listing (which needs `instructions` + `skills` + the resolved dirs together).
   *  Optional so older fakes stay valid — absent just means an empty listing. */
  getConfig?(projectId: string): ProjectConfig | null | undefined;
  /** The bounded, delimited system-prompt append for a project's authored
   *  instructions, or null when it has none (inject nothing). */
  buildInstructionsInjection(projectId: string): string | null;
  /** Stable ids for the individual authored instruction entries, for the usage
   *  ledger. Optional so older fakes stay valid — absent just means uncounted. */
  listInstructions?(projectId: string): string[];
  /** A project's config-sourced external MCP servers (name → config), or `{}`.
   *  Handed to the runtime alongside Dispatch's own servers. */
  getMcpServers(projectId: string): Record<string, McpServerConfig>;
  /** A project's config-sourced skills (from `.dispatch/skills/`), or `[]`.
   *  Materialized into the session cwd's `.claude/skills/` so the SDK finds them. */
  getSkills(projectId: string): SkillConfig[];
  /** A project's committed per-server MCP on/off pins (manifest `mcpEnabled`),
   *  or `{}`. The more specific of the two layers — it wins over the app's own
   *  pins (see `mcp-enablement.ts`). Optional so older fakes stay valid. */
  getMcpEnabled?(projectId: string): Record<string, boolean>;
  /** Secret name → consumers referencing it in this project's config. Optional for older fakes. */
  secretReferences?(projectId: string): Record<string, string[]>;
  /** A project's bundled-browser block, or undefined when the manifest says
   *  nothing — which means the `auto` default, NOT off. Optional so older fakes
   *  stay valid. */
  getBrowserConfig?(projectId: string): BrowserMcpConfig | undefined;
  /** A project's config-sourced sub-apps. Read from config rather than the
   *  store copy so a live manifest edit gates the browser servers on the next
   *  session. Optional so older fakes stay valid. */
  getSubApps?(projectId: string): SubApp[];
  /** A project's authored spawn-chat consent override, or null when it has none
   *  (then the app setting decides). Optional so older fakes stay valid. */
  getSpawnAutoApprove?(projectId: string): boolean | null;
  /** A project's authored `defaults:` block — the project layer of the chat
   *  posture chain — or null when it has none. Optional so older fakes stay
   *  valid; absent just means the app layer answers. */
  getDefaults?(projectId: string): ProjectConfigDefaults | null;
  /** A project's authored chat-nesting cap, or null when it has none (then
   *  `DEFAULT_SPAWN_MAX_DEPTH` applies). Optional so older fakes stay valid. */
  getSpawnMaxDepth?(projectId: string): number | null;
}

/**
 * The read-only inspection surface, narrowed to what a session needs. Mirrors
 * {@link ManagerMcpInspect} except that `projectInfo` also takes the CALLER's
 * project id — the tool lets the agent omit `project` and mean "my own", and
 * only the broker knows which that is.
 */
/**
 * The slice of the plugin host a session needs: the modes enabled plugins
 * contribute (a fourth home, resolved under project and store) and every
 * declared plugin MCP server (selected per session by `selectPluginMcpServers`).
 */
export interface BrokerPluginContributions {
  modes(): ModeConfig[];
  mcpServers(): PluginMcpDeclaration[];
  /**
   * Resolves once every installed plugin has had its `activate` (or its budget
   * ran out). Awaited only when a chat's provider is not registered — see
   * `startHarnessSession`.
   */
  activationSettled?(): Promise<void>;
  /** Its plugin is being updated: a turn started on it now would be ended with it. */
  restartingProvider?(kind: string): boolean;
}

export interface BrokerInspect {
  findChats(q: FindChatsQuery): Promise<FindChatsResult>;
  readChat(q: ReadChatQuery): Promise<ReadChatResult>;
  projectInfo(q: ProjectInfoQuery, callerProjectId?: string): Promise<ProjectInfoResult>;
  projectList(instance?: InspectInstance): Promise<ProjectListEntry[]>;
}

export interface SessionBrokerOptions {
  store: Store;
  bus: EventBus;
  /** Max concurrently-active sessions (running + awaiting-input). Default 6. */
  maxActiveSessions?: number;
  /** Minutes a session may sit idle before its subprocess is retired. 0 = never. */
  idleSessionMinutes?: number;
  /** How often the idle sweep runs. Tests pass 0 to drive it by hand. */
  idleSweepMs?: number;
  /** Persistent-terminal service exposed to sessions as `mcp__dispatch-workspace__terminal`. */
  terminals?: TerminalService;
  /** Plugins' agent tools (`ctx.tools`). Absent ⇒ sessions get none. */
  pluginTools?: Pick<PluginToolRegistry, "bind">;
  /**
   * Plugin terminal backends (#414): told when the idle sweep retires a chat,
   * asked for the "where your terminal runs" prompt section, and the source of
   * the forwarded ports terminal results list. Absent or empty ⇒ none of that.
   */
  terminalBackends?: Pick<TerminalBackendRegistry, "size" | "chatIdle" | "agentNote" | "ports"> &
    Partial<
      Pick<
        TerminalBackendRegistry,
        "locations" | "checkLocation" | "chatLocation" | "canHostProcesses" | "defaultBackendOf" | "labelOf"
      >
    >;
  /**
   * The relay for MCP servers placed on another machine (E7). Absent ⇒ every
   * server runs locally, whatever `location` says.
   */
  mcpPlacement?: Pick<McpPlacementService, "place" | "socketPath">;
  /** Per-project agent memory: injected at start + exposed as `mcp__dispatch-memory__remember|recall|forget`. */
  memory?: MemoryService;
  /**
   * The secret store behind `mcp__dispatch-secrets__*`, and the refresher its
   * saves go through. A getter for the refresher because it is built AFTER the
   * broker — it needs the broker to reconnect live chats.
   */
  secrets?: SecretsService;
  /** App-level SSH keys and each chat's ssh-agent (omitted → no ssh tools, no SSH_AUTH_SOCK). */
  sshKeys?: SshKeysService;
  /** Tags what a session starts with its chat. See `owner-tags.ts`. */
  ownerEnv?: OwnerEnvFor;
  secretRefresher?: () => SecretRefresher | undefined;
  /** The project's issue tracker behind `mcp__dispatch-issues__*`. */
  issues?: IssueService;
  /** The artifact store behind `mcp__dispatch-artifacts__*`. */
  artifacts?: ArtifactService;
  /** Git history of the memory dir: backs `mcp__dispatch-memory__memory_history`. Optional —
   *  without it that one tool reports itself unavailable and the rest still work. */
  memoryHistory?: MemoryHistoryService;
  /** App-level (shipped + user-global) instructions and skills, and the write
   *  surface behind `mcp__dispatch-config__config_write`. Optional — without it
   *  the `config_*` tools are simply not offered. */
  authored?: AuthoredConfigService;
  /** The human's always-on house rules (global + project). Optional — without
   *  it no house-rules section is injected. */
  houseRules?: HouseRulesService;
  /**
   * What rides on every turn, resolved project-over-app (see
   * `resolveAgentContext`). Optional — without it the shipped defaults apply,
   * which is exactly what every install did before the setting existed.
   */
  agentContext?: (projectId?: string) => ResolvedAgentContext | Promise<ResolvedAgentContext>;
  /** The composer's `/` menu — given each live session's command list to cache. */
  slashCommands?: SlashCommandService;
  /** GitHub control plane: backs `mcp__dispatch-github__watch_pr`'s checks/threads/merge polls. */
  github?: GitHubService;
  /** SubApp runner: backs `mcp__dispatch-workspace__run_subapp` (launch apps + get a URL). */
  runner?: RunnerService;
  /** Worktrees: resolve/create a launch dir for run_subapp + list branches. */
  worktrees?: WorktreeService;
  /** Self-contained `.dispatch/` config: source of truth for authored
   *  agents/modes/instructions (config wins over `.data` on id collision). */
  projectConfig?: BrokerProjectConfig;
  /** The providers chats run on — every chat, Claude's included. */
  harnesses?: HarnessRegistry;
  /**
   * Cached login state per provider account. When given, a chat whose account
   * last probed as logged out is refused as `logged-out` before its turn
   * starts, instead of failing mid-turn on the runtime's auth error (#428).
   */
  logins?: ProviderLogins;
  /** HTTP front door for Dispatch's manager MCP tools (required by Codex). */
  managerMcp?: ManagerMcpBridge;
  /** Read-only cross-chat inspection behind `chat_find`/`chat_read`/`project_info`. */
  inspect?: BrokerInspect;
  /**
   * Registers a project — the same `createProject` behind `POST /api/projects`.
   * Omitted → no `project_create` tool.
   */
  createProject?: (body: Record<string, unknown>) => Promise<Project>;
  /**
   * The usage ledger. Optional, and every call into it is fire-and-forget: a
   * broker without one behaves identically, just uncounted. Telemetry must never
   * be able to fail a turn.
   */
  metrics?: MetricsService;
  /** The token ledger (Metrics → Tokens). Optional and fire-and-forget, like `metrics`. */
  tokens?: TokenLedger;
  /**
   * This project's reviewer identity — the committed policy joined to the
   * app-wide credential.
   *
   * A function rather than a field on the resolved workflow because the token is
   * a SECRET living outside the repo: `resolveWorkflow` is pure and runs in a
   * package with no filesystem, so the join has to happen somewhere that can
   * read the config dir. Absent → `post_review` posts as whoever `gh` is.
   */
  resolveReviewer?: (
    projectId: string | undefined,
  ) => Promise<{ policy: ResolvedReviewAgent; reviewers: string[]; token?: string } | null>;
  /**
   * Hand every `watch_pr` poll to the PR catalog.
   *
   * This is what makes ONE poll body worth having. An agent watching its own PR
   * is already asking GitHub the exact question the background sweep asks, at a
   * far tighter interval; before this, that answer was read once and thrown
   * away, and the app went on believing whatever the last sweep had seen.
   */
  onPrSnapshot?: (chatId: string, snapshot: PrPollSnapshot) => void;
  /**
   * The tracked-PR catalog, for the PR tools' cards. Absent → the tools answer
   * in prose and the transcript renders them the way it always did.
   */
  prRegistry?: SessionPrRegistry;
  /**
   * How deep a chat already sits in the sidebar's tree (see `chat-nesting.ts`).
   *
   * A function rather than a lookup of the broker's own: the walk follows the
   * REVIEWER edge as well as the direct one, so it needs the PR records. Absent → every chat reads as depth 0 and the cap never bites, which is
   * the right failure for a policy whose whole job is to be soft.
   */
  chatNestingDepth?: (chatId: string) => Promise<number>;
  deps?: SessionBrokerDeps;
}

/**
 * What a broker reaches that is built around it, handed over in one go by
 * `SessionBroker.attach`. All of it is required, so forgetting one is a compile
 * error. It used to be seven separate assignments, and a missing one was a tool
 * that sessions were silently not offered.
 *
 * "Absent" below is a broker nothing was attached to, as in most tests.
 */
export interface SessionBrokerAttachments {
  /**
   * Called when a turn ends in ERROR, with the SDK's message. The broker doesn't
   * interpret it — the ResumeScheduler decides whether it was a usage limit and
   * either moves the chat to a fallback account or schedules it to continue
   * itself (see services/resume-scheduler.ts).
   *
   * `hit` is the harness seam's already-normalized limit, forwarded rather than
   * flattened into `reason`: it carries an exact reset timestamp for the
   * runtimes that report one, which no amount of parsing the prose recovers.
   */
  onTurnError: (chatId: string, reason: string | undefined, hit?: HarnessLimitHit) => void;
  /**
   * Hand a freshly-created PR to the review watcher. Absent → `create_pr` says so
   * out loud rather than implying it's watched.
   */
  armPrWatch: (chatId: string, ref: PRRef) => void;
  /**
   * A session just asked for a review on a PR (`request_review`). Tells the
   * watcher to poll it and spawn the reviewer now rather than on its next
   * sweep. Absent → the sweep picks it up, as it always did.
   */
  onReviewRequested: (chatId: string, repo: string, number: number) => void;
  /**
   * Create + start a chat on the agent's behalf, once the human has approved it
   * (see `mcp__dispatch-chat__spawn_chat`). Creating a chat goes through the
   * `createChat` / `ensureSession` pair, which needs the whole service container —
   * and the container is built around the broker, not before it. Absent → the
   * tool isn't offered at all, rather than offered and broken.
   */
  spawnChat: (input: {
    request: SpawnChatRequest;
    project: SpawnChatTarget;
    /** The chat that asked, so the new one can be traced back to it. */
    parentChatId: string;
  }) => Promise<SpawnedChat>;
  /**
   * Chat-to-chat messaging (`chat_send` / `chat_ask` / `chat_reply` /
   * `chat_state`). Late for the same reason as `spawnChat`: WAKING a dormant
   * target goes through `ensureSession`. Absent -> the four tools are not
   * offered at all, rather than offered and broken.
   */
  messenger: ChatMessenger;
  /** Messages queued for later. Late like `messenger`: delivering one can start a session. */
  wakes: Pick<ChatWakes, "queue" | "visibleTo" | "cancel">;
  /** The schedules of any project. Late because the runner it reports from starts chats. */
  schedules: ScheduleEditor;
  /** What every chat uses. Late because attributing a process needs the broker's own session pids. */
  resources: AgentResources;
  /**
   * The plugin host's contributions — modes and MCP servers. The host adapts
   * over the services the container builds AROUND this broker, so it cannot
   * exist yet when the broker is constructed. Absent → no plugin contributes.
   */
  plugins: BrokerPluginContributions;
  /**
   * The live-preview probe (`GET /api/chats/:id/browser`), so
   * `request_browser_takeover` can refuse at once when there is no local
   * browser for the human to drive. Absent -> the tool is not offered at all.
   */
  browserPreviewStatus: (chatId: string) => Promise<BrowserPreviewStatus>;
}

/** The services a session is assembled from, as the broker was built with them. */
export type SessionServices = Pick<
  SessionBrokerOptions,
  | "store"
  | "terminals"
  | "terminalBackends"
  | "mcpPlacement"
  | "memory"
  | "memoryHistory"
  | "secrets"
  | "sshKeys"
  | "ownerEnv"
  | "issues"
  | "artifacts"
  | "authored"
  | "houseRules"
  | "github"
  | "runner"
  | "worktrees"
  | "projectConfig"
  | "harnesses"
  | "inspect"
  | "createProject"
  | "pluginTools"
>;
