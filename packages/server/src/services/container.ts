/**
 * Service container — the single wiring seam the routes/WS layer builds on.
 *
 * `createServices()` constructs (or accepts injected fakes for) every backend
 * service off one shared {config, store, bus} context. It only connects: each
 * subsystem is built by a `wire*` function in wiring/, in the order below, and
 * what `start()`, `warm()` and `dispose()` do is in wiring/lifecycle.ts. A new
 * service goes in the wiring module it belongs to, and logic goes in a service
 * module, where it can be tested without building any of this.
 *
 * A group that needs something built later takes it as a function. A wiring
 * module may import only TYPES from this file, or the two load in a cycle.
 *
 * Tests pass fully-formed fakes via `overrides`; production gets the real
 * execa/SDK-backed services. `start()`/`dispose()` bound the background work.
 */
import type { ServerConfig } from "../config.js";
import type { Store } from "../store/index.js";
import { launchAgentTask } from "./agent-tasks.js";
import type { SecretsService } from "./secrets.js";
import type { SshKeysService } from "./ssh-keys/service.js";
import { SecretRefresher } from "./secret-refresh.js";
import type { EventBus } from "../bus.js";
import { createChat, ensureSession, type CreateChatInput } from "./chat-creation.js";
import type { ChatMessenger } from "./chat-messenger.js";
import { nestingDepthOf } from "./chat-spawn.js";
import type { ChannelChatService } from "./channel-chats.js";
import type { ChatSummaryService } from "./chat-summary.js";
import type { ChatCompletionNotices } from "./chat-completion-notice.js";
import type { NoticeGate } from "./queued-notice.js";
import { BrowserPreviewService } from "./browser-preview.js";
import { browserProcessOwner } from "./browser-owner.js";
import { SessionBroker } from "./session-broker.js";
import type { TerminalService } from "./terminal.js";
import type { TerminalBackendRegistry } from "./terminal-backends.js";
import type { MemoryService } from "./memory.js";
import type { AuthoredConfigService } from "./authored-config.js";
import type { HouseRulesService } from "./house-rules.js";
import type { ClaudeMemoryService } from "./claude-memory.js";
import type { SlashCommandService } from "./slash-commands.js";
import type { MemoryCommitter } from "./memory-committer.js";
import type { MemoryHistoryService } from "./memory-history.js";
import type { ProjectConfigService } from "./project-config.js";
import type { ProjectConfigArchive } from "./project-config-archive.js";
import { createProject } from "./project-create.js";
import type { InspectService } from "./inspect.js";
import { TitleService, makeFakeTitleGenerator } from "./title.js";
import type { CheckpointService } from "./checkpoint.js";
import type { WorktreeService } from "./worktree.js";
import type { WorktreeDetector } from "./worktree-detector.js";
import type { WorktreeReaper } from "./worktree-reaper.js";
import type { RetentionService } from "./retention.js";
import { deleteChat } from "./chat-deletion.js";
import type { GitService } from "./git.js";
import type { GrowthService } from "./growth.js";
import type { ProjectPulseService } from "./project-pulse.js";
import type { CommitMessageService } from "./commit-message.js";
import type { RunnerService } from "./runner.js";
import type { ProcessService } from "./processes.js";
import type { ChatProcessService } from "./chat-processes.js";
import type { ProcessTracker } from "./process-tracker.js";
import type { ResourceService } from "./resources.js";
import type { ResourceHistory } from "./resource-history/service.js";
import type { GitHubService } from "./github.js";
import type { CiService } from "./ci.js";
import type { IssueService } from "./issues/service.js";
import type { ArtifactService } from "./artifacts.js";
import type { IssueWatcher } from "./issue-watcher.js";
import type { ScheduleRunner } from "./schedule-runner.js";
import type { ChatWakes } from "./chat-wakes.js";
import type { Notifier } from "./notifier.js";
import type { WebhookService } from "./webhooks.js";
import type { EventFeedService } from "./event-feed.js";
import type { ChatStreamService } from "./chat-stream.js";
import type { PushService } from "./push.js";
import type { AttentionQueue } from "./attention.js";
import type { HomeService } from "./home.js";
import { ReleaseService } from "./release.js";
import type { ResumeScheduler } from "./resume-scheduler.js";
import type { FailoverService } from "./failover.js";
import type { RestartResumeService } from "./restart-resume.js";
import type { PauseService } from "./pause.js";
import type { PluginApply } from "./plugin-apply.js";
import type { TrunkSyncService } from "./trunk-sync.js";
import { brokerPrCatalog, recordWatchedPoll, reviewerFor } from "./pr-review-hooks.js";
import type { PrReviewWatcher } from "./pr-review-watcher.js";
import type { WorkflowRunWatcher } from "./workflow-run-watcher.js";
import type { PrRegistry } from "./pr-registry.js";
import type { LaunchTask } from "./unattended-chats.js";
import { attachToBroker } from "./wiring/broker.js";
import { createLifecycle } from "./wiring/lifecycle.js";
import { wireMessaging } from "./wiring/messaging.js";
import { wireOutbound } from "./wiring/outbound.js";
import { ownerEnvFor } from "./owner-tags.js";
import { lazyInstance, wirePlugins } from "./wiring/plugins.js";
import { wireProcesses } from "./wiring/processes.js";
import { wireProjectConfig } from "./wiring/project-config.js";
import { wirePullRequests } from "./wiring/pull-requests.js";
import { wireRecovery } from "./wiring/recovery.js";
import { wireSpawning } from "./wiring/spawning.js";
import { wireTerminals } from "./wiring/terminals.js";
import { wireUnattended } from "./wiring/unattended.js";
import { wireUsage } from "./wiring/usage.js";
import { wireWorkspace } from "./wiring/workspace.js";
import { wireWorktrees } from "./wiring/worktrees.js";
import { FileIndexService } from "./file-index.js";
import type { MetricsService } from "./metrics.js";
import type { MetricsBackfill } from "./metrics-backfill.js";
import type { PrFlowCollector } from "./pr-flow.js";
import type { TokenLedger } from "./metrics-tokens.js";
import type { MetricsReader } from "./metrics-reader.js";
import type { LimitLedger } from "./limit-ledger.js";
import type { LimitSampler } from "./limit-sampler.js";
import { FsExplorerService } from "./fs-explorer.js";
import { defaultRegistry } from "../harness/default-registry.js";
import type { HarnessRegistry } from "../harness/index.js";
import { ProviderLogins } from "./provider-logins.js";
import { AccountLogins } from "./account-login.js";
import { ManagerMcpBridge } from "./mcp/manager-http.js";
import type { PluginService } from "../plugins/service.js";
import { PluginToolRegistry } from "../plugins/tools.js";
import type { PluginInspector } from "../plugins/inspect/index.js";
import type { PluginUpdateWatcher } from "../plugins/inspect/watcher.js";
import type { PluginCatalogService } from "../plugins/inspect/catalogs.js";
import type { PluginOAuthService } from "../plugins/oauth.js";
import { pluginMcpServersUsingSecret } from "../plugins/contributions.js";
import { logger } from "../log.js";

const log = logger("services");

/** The shared base every service hangs off. */
export interface ServiceBase {
  config: ServerConfig;
  store: Store;
  bus: EventBus;
  /** Started by `pnpm dev`. Only `ctx.instance.role` reads it. */
  dev?: boolean;
}

/** Injectable service overrides (tests supply fakes; prod omits them). */
export interface ServiceOverrides {
  secrets?: SecretsService;
  sshKeys?: SshKeysService;
  issues?: IssueService;
  harnesses?: HarnessRegistry;
  logins?: ProviderLogins;
  managerMcp?: ManagerMcpBridge;
  broker?: SessionBroker;
  terminals?: TerminalService;
  terminalBackends?: TerminalBackendRegistry;
  memory?: MemoryService;
  authored?: AuthoredConfigService;
  houseRules?: HouseRulesService;
  claudeMemory?: ClaudeMemoryService;
  slashCommands?: SlashCommandService;
  memoryCommitter?: MemoryCommitter;
  memoryHistory?: MemoryHistoryService;
  projectConfig?: ProjectConfigService;
  projectConfigArchive?: ProjectConfigArchive;
  inspect?: InspectService;
  title?: TitleService;
  checkpoints?: CheckpointService;
  worktrees?: WorktreeService;
  worktreeDetector?: WorktreeDetector;
  worktreeReaper?: WorktreeReaper;
  retention?: RetentionService;
  git?: GitService;
  growth?: GrowthService;
  projectPulse?: ProjectPulseService;
  commitMessage?: CommitMessageService;
  runner?: RunnerService;
  processes?: ProcessService;
  chatProcesses?: ChatProcessService;
  processTracker?: ProcessTracker;
  resources?: ResourceService;
  github?: GitHubService;
  ci?: CiService;
  notifier?: Notifier;
  webhooks?: WebhookService;
  eventFeed?: EventFeedService;
  chatStream?: ChatStreamService;
  push?: PushService;
  attention?: AttentionQueue;
  home?: HomeService;
  release?: ReleaseService;
  resume?: ResumeScheduler;
  failover?: FailoverService;
  restartResume?: RestartResumeService;
  fileIndex?: FileIndexService;
  metrics?: MetricsService;
  metricsBackfill?: MetricsBackfill;
  tokens?: TokenLedger;
  /**
   * Run Metrics-route reads on the metrics worker thread. Defaults to on,
   * except under vitest: every suite that builds services would otherwise
   * start a thread (and a tsx loader inside it) it never reads from. The
   * worker has its own suite, metrics-reader.test.ts.
   */
  metricsWorker?: boolean;
  fsExplorer?: FsExplorerService;
  trunkSync?: TrunkSyncService;
  prReviewWatcher?: PrReviewWatcher;
  issueWatcher?: IssueWatcher;
  scheduleRunner?: ScheduleRunner;
  prRegistry?: PrRegistry;
  chatMessenger?: ChatMessenger;
  chatCompletionNotices?: ChatCompletionNotices;
  /**
   * Triage for the app's own unprompted messages (child-run and background-exit
   * notices). Absent = deliver everything. See `queued-notice.ts`.
   */
  noticeGate?: NoticeGate;
  plugins?: PluginService;
  pluginApply?: PluginApply;
  pluginInspector?: PluginInspector;
  pluginUpdates?: PluginUpdateWatcher;
  pluginCatalogs?: PluginCatalogService;
  pluginOAuth?: PluginOAuthService;
}

/** Everything the routes/WS layer needs, wired to one bus + store. */
export interface Services extends ServiceBase {
  /** Installed agent runtimes and their capability/model catalogues. */
  harnesses: HarnessRegistry;
  /** Cached login state per provider account — what `logged-out` is judged by. */
  logins: ProviderLogins;
  /** Provider sign-ins started from Settings → Accounts, one per account. */
  accountLogins: AccountLogins;
  /** HTTP front door used by runtimes that cannot consume in-process MCP. */
  managerMcp: ManagerMcpBridge;
  broker: SessionBroker;
  /** Encrypted app-wide + per-project secrets behind `${secret:NAME}`. */
  secrets: SecretsService;
  /** App-level SSH keys, their grants, and each chat's ssh-agent. */
  sshKeys: SshKeysService;
  /** Which tracker a project's issues live in, and a provider-neutral handle on it. */
  issues: IssueService;
  /** Pages, SVGs and documents agents publish into the pane beside a chat. */
  artifacts: ArtifactService;
  /** Pushes a changed secret through config, live chats and running sub-apps. */
  secretRefresher: SecretRefresher;
  terminals: TerminalService;
  /** Plugin-supplied places for those shells to run, and the ports they forward (#414). */
  terminalBackends: TerminalBackendRegistry;
  memory: MemoryService;
  /** App-level (shipped + user-global) instructions and skills. */
  authored: AuthoredConfigService;
  /** The human's always-on, size-capped house rules (global + per project). */
  houseRules: HouseRulesService;
  /** Claude Code's own auto-memory dir for a project, surfaced for curation. */
  claudeMemory: ClaudeMemoryService;
  /** What the composer's `/` menu offers for a chat. */
  slashCommands: SlashCommandService;
  /** Lands memory writes as commits on the primary checkout (profile-driven). */
  memoryCommitter: MemoryCommitter;
  /** Reads those commits back — when each fact was written, and what was retired. */
  memoryHistory: MemoryHistoryService;
  projectConfig: ProjectConfigService;
  projectConfigArchive: ProjectConfigArchive;
  /** Read-only cross-chat/project reads behind the session MCP's inspect tools. */
  inspect: InspectService;
  title: TitleService;
  checkpoints: CheckpointService;
  worktrees: WorktreeService;
  worktreeDetector: WorktreeDetector;
  /** Removes worktrees whose branch has landed, so nobody has to remember to. */
  worktreeReaper: WorktreeReaper;
  /** Deletes stale checkpoints, settled reviewer chats and old tool-output images. */
  retention: RetentionService;
  /** Working-copy git (status/stage/commit/branch/stash) for the Source Control UI. */
  git: GitService;
  /** The Growth tab's on-demand `git log --numstat` walk. Stateless, no cache. */
  growth: GrowthService;
  /** The last month of a project's trunk, for its Home page. Walked once, then added to. */
  projectPulse: ProjectPulseService;
  /** One-shot AI commit messages drafted from the staged diff. */
  commitMessage: CommitMessageService;
  runner: RunnerService;
  processes: ProcessService;
  /** Per-chat process totals for the sidebar, and the manual reap behind them. */
  chatProcesses: ChatProcessService;
  processTracker: ProcessTracker;
  resources: ResourceService;
  /** What each chat cost over time: recorded from every sweep, read by `GET /api/resources/history`. */
  resourceHistory: ResourceHistory;
  github: GitHubService;
  /** The CI/CD page's provider-neutral read/act layer (GitHub Actions today). */
  ci: CiService;
  notifier: Notifier;
  /** Signed outbound POSTs of bus events to subscribed URLs; see services/webhooks.ts. */
  webhooks: WebhookService;
  /** The durable "what happened" log integrations poll; see services/event-feed.ts. */
  eventFeed: EventFeedService;
  /** Live per-chat SSE for integrations — `GET /api/integration/chats/:id/stream`; see services/chat-stream.ts. */
  chatStream: ChatStreamService;
  /** Server-sent Web Push — the only delivery path an iOS home-screen app has. */
  push: PushService;
  attention: AttentionQueue;
  /** The cross-project overview behind the homepage. */
  home: HomeService;
  /** Knows whether a newer Dispatch release exists, and can launch the installer. */
  release: ReleaseService;
  /** Schedules a chat to continue itself once a usage limit lifts. */
  resume: ResumeScheduler;
  /** Account failover on a usage limit. See services/failover.ts. */
  failover: FailoverService;
  /** Continues chats a deliberate restart (usually an update) cut short. */
  restartResume: RestartResumeService;
  /** The global pause/resume control. See services/pause.ts. */
  pause: PauseService;
  /** Chats an integration starts (`spawn_chat` on the external mount, `POST /api/integration/chats`). */
  channelChats: ChannelChatService;
  /** `chat_summarize` / `GET /api/integration/chats/:id/summary`. */
  chatSummaries: ChatSummaryService;
  /** Chat-to-chat messaging behind `chat_send`/`chat_ask`/`chat_reply`/`chat_state`. */
  chatMessenger: ChatMessenger;
  chatCompletionNotices: ChatCompletionNotices;
  /** Live view (and take-over) of the agent's headless browser: `routes/browser-preview.ts`. */
  browserPreview: BrowserPreviewService;
  /** Installed plugins under `<configDir>/plugins/`: discovery, activation, their route tables. */
  plugins: PluginService;
  /** Settings → Plugins → Inspect from URL: read a plugin at a git URL without running it, and install that exact sha. */
  /** Who uses a plugin, and applying its update around them. */
  pluginApply: PluginApply;
  pluginInspector: PluginInspector;
  /** Background update checks for git-installed plugins, and the `auto` policy. */
  pluginUpdates: PluginUpdateWatcher;
  /** Settings → Plugins → Catalogs: collection URLs listed for browsing, the built-in one included. */
  pluginCatalogs: PluginCatalogService;
  /** The host-run OAuth client flow behind `ctx.oauth` and the plugin pane's Connect button. */
  pluginOAuth: PluginOAuthService;
  fileIndex: FileIndexService;
  /** The SQLite usage ledger behind the Metrics view. */
  metrics: MetricsService;
  /** The one-time transcript import that gives that view history on day one. */
  metricsBackfill: MetricsBackfill;
  /** Tokens and cost per turn × model × account — Metrics → Tokens. */
  tokens: TokenLedger;
  /** Every account's limit windows over time, and their resets — Metrics → Limits. */
  limits: LimitLedger;
  /** Where the Metrics routes' reads run: the metrics worker thread. */
  metricsReader: MetricsReader;
  /** The one schedule that reads every account's limits into {@link limits}. */
  limitSampler: LimitSampler;
  /** Directory listings, stats, drives/mounts and writes for the file explorer. */
  fsExplorer: FsExplorerService;
  /** Fast-forwards a project's primary checkout after its PRs land. */
  trunkSync: TrunkSyncService;
  /** Raises `review` attention (and wakes the owning chat) on PR activity. */
  prReviewWatcher: PrReviewWatcher;
  /** Sends `workflow-update` while a repo has GitHub Actions runs going. */
  workflowRunWatcher: WorkflowRunWatcher;
  /** Polls enrolled projects' trackers and starts a chat per batch of new issues. */
  issueWatcher: IssueWatcher;
  /** Fires each project's `.dispatch/schedules/` on its cron. */
  scheduleRunner: ScheduleRunner;
  /** Messages queued to wake a chat at a set time. */
  chatWakes: ChatWakes;
  /** The tracked-PR catalog — the Workspace view's third registry. */
  prRegistry: PrRegistry;
  /** Times merged PRs for Metrics; the route asks it what GitHub would not answer. */
  prFlowCollector: PrFlowCollector;
  /** Start background wiring (attention, notifier, auto-checkpoint). Bounded. */
  start(): Promise<void>;
  /**
   * The rest of boot — the part whose cost scales with the install. Called from
   * `start.ts` AFTER `app.listen()`, never from `buildApp()`: awaiting it with
   * the port shut is what made the updater roll healthy builds back. Memoised
   * and never rejects.
   */
  warm(): Promise<void>;
  /** Tear everything down (broker sessions, runners, subscriptions). */
  dispose(): Promise<void>;
}

export function createServices(
  base: ServiceBase,
  overrides: ServiceOverrides = {},
): Services {
  const { config, store, bus } = base;
  // Creating a chat and rebuilding a session need the whole container, so these
  // close over `services`, which is assembled last. Only ever called after that.
  const startChat = (input: CreateChatInput) => createChat(services, input);
  const openSession = (chatId: string) => ensureSession(services, chatId);
  const launchTask: LaunchTask = (input) => launchAgentTask(services, input);
  // Empty until the provider plugins register in `start()`. The
  // `DISPATCH_FAKE_SDK=1` echo the E2E runs on lives in the Claude plugin
  // itself (`createClaudeHarness`), the one place a `ClaudeHarness` is built.
  const harnesses = overrides.harnesses ?? defaultRegistry();
  // Login state per provider account, cached so a turn never waits on a probe.
  // A flip in whether a chat may run is announced like a plugin toggle, so an
  // open composer's "not logged in" banner appears or clears by itself.
  const logins =
    overrides.logins ??
    new ProviderLogins({
      harnesses,
      settings: () => store.getSettings(),
      onChange: () => bus.publish({ type: "providers-changed" }),
    });
  const accountLogins = new AccountLogins({
    harnesses,
    logins,
    settings: () => store.getSettings(),
  });
  const managerMcp =
    overrides.managerMcp ?? new ManagerMcpBridge(`http://127.0.0.1:${config.port}`);
  const instance = lazyInstance(config.dataDir, base.dev);
  const ownerEnv = ownerEnvFor(() => instance()?.id);
  const { pluginCleanups, terminalBackends, sshKeys, terminals, mcpPlacement } = wireTerminals({
    ownerEnv,
    config, store, bus, overrides,
    projectConfig: () => projectConfig,
    git: () => git,
    plugins: () => plugins,
  });
  const { metrics, metricsBackfill, tokens, tokenBackfill, limits, limitSampler, metricsReader, prFlow } = wireUsage({
    store, bus, harnesses, overrides,
  });
  const {
    secrets, projectConfig, memory, authored, agentContextFor, houseRules, claudeMemory, slashCommands,
    memoryCommitter, memoryHistory, projectConfigArchive, inspect,
  } = wireProjectConfig({ config, store, bus, overrides, trunkSync: () => trunkSync });
  const {
    trunkSync, github, prRegistry, ci, issues, artifacts, checkpoints, worktrees, git, growth, projectPulse, commitMessage,
    runner, processes,
  } = wireWorkspace({
    store, bus, harnesses, projectConfig, secrets, sshKeys, terminals, overrides,
    processTracker: () => processTracker,
    ownerEnv,
  });
  // `ctx.tools`: plugins register into it, every session serves from it.
  const pluginTools = new PluginToolRegistry();
  const broker =
    overrides.broker ??
    new SessionBroker({
      store,
      bus,
      logins,
      maxActiveSessions: config.maxActiveSessions,
      idleSessionMinutes: config.idleSessionMinutes,
      terminals,
      terminalBackends,
      pluginTools,
      mcpPlacement,
      memory,
      secrets,
      sshKeys,
      ownerEnv,
      issues,
      artifacts,
      // Built below, after the broker it depends on; only ever called from a tool.
      secretRefresher: (): SecretRefresher => secretRefresher,
      memoryHistory,
      authored,
      houseRules,
      agentContext: agentContextFor,
      slashCommands,
      github,
      runner,
      worktrees,
      // Self-contained `.dispatch/` config: authored agents/modes/
      // instructions (source of truth) resolved config-first, `.data` fallback.
      projectConfig,
      harnesses,
      managerMcp,
      inspect,
      // `project_create` runs the route's own create, so a project an agent
      // registers is indistinguishable from one made with Add project.
      createProject: (body) => createProject({ store, bus, git, projectConfigArchive }, body),
      metrics,
      tokens,
      resolveReviewer: (projectId) => reviewerFor(store, projectId),
      onPrSnapshot: (chatId, snapshot) => recordWatchedPoll(prRegistry, chatId, snapshot),
      prRegistry: brokerPrCatalog(prRegistry),
      chatNestingDepth: (chatId) => nestingDepthOf(store, chatId),
    });
  const { procTableReader, refreshKnownChats, processTracker, chatProcesses, resources, resourceHistory } = wireProcesses({
    store, bus, broker, metricsReader, terminals, processes, runner, overrides,
    instanceId: () => instance()?.id,
  });
  const title =
    overrides.title ??
    new TitleService({
      store,
      bus,
      harnesses,
      generateText:
        process.env.DISPATCH_FAKE_SDK === "1" ? makeFakeTitleGenerator() : undefined,
    });
  const { worktreeDetector, worktreeReaper, retention } = wireWorktrees({
    store, bus, broker, checkpoints, worktrees, terminals, runner, artifacts, overrides,
    deleteChat: (chatId) => deleteChat(services, chatId),
  });
  // The half of the settle rule that is a FACT, not elapsed time: a queued message,
  // a parked peer message or a chat between accounts is a turn about to open.
  const hasPendingWork = (chatId: string): boolean =>
    broker.hasPendingWork(chatId) || chatMessenger.hasPending(chatId) || resume.isRecovering(chatId);
  const { notifier, webhooks, eventFeed, chatStream, push, attention, home } = wireOutbound({
    config, store, bus, broker, metrics, overrides, hasPendingWork,
  });
  // "Is there a newer Dispatch than this one." Inert on a payload built from
  // source: with no release-manifest.json there is nothing to compare against.
  // The channel subscription is read/written through the settings store because
  // it lives in `config/`, the one directory an update never replaces.
  const release =
    overrides.release ??
    new ReleaseService({
      bus,
      channelStore: {
        read: async () => (await store.getSettings()).updateChannel ?? "stable",
        write: async (updateChannel) => {
          // Read-modify-write against the CURRENT settings, not a captured copy:
          // this runs whenever the user flips the switch, long after boot.
          const current = await store.getSettings();
          await store.saveSettings({ ...current, updateChannel });
        },
      },
    });
  // Backs the composer's file-path picker: the browser can't see the filesystem,
  // so real paths have to be listed server-side.
  const fileIndex = overrides.fileIndex ?? new FileIndexService();
  // Backs the file explorer (modal picker + full page). Distinct from
  // `fileIndex` on purpose: that one is git-backed and repo-scoped, which is
  // right for "@-mention a file in this project" and useless for "find the CSV
  // on the D: drive".
  const fsExplorer = overrides.fsExplorer ?? new FsExplorerService();
  const { failover, resume, restartResume, pause } = wireRecovery({
    store, bus, harnesses, logins, broker, chatProcesses, overrides,
    ensureSession: openSession,
  });
  const { prReviewWatcher, prFlowCollector, workflowRunWatcher } = wirePullRequests({
    store, bus, github, prRegistry, broker, overrides, launchTask, prFlow,
    ensureSession: openSession,
  });
  const { issueWatcher, scheduleRunner, chatWakes } = wireUnattended({
    store, bus, projectConfig, issues, release, broker, overrides, launchTask,
    createChat: startChat,
    ensureSession: openSession,
  });
  const { chatMessenger, channelChats, chatSummaries } = wireMessaging({
    store, bus, broker, harnesses, managerMcp, inspect, memory, memoryHistory, issues, authored, eventFeed,
    attention, chatProcesses, overrides,
    createChat: startChat,
    ensureSession: openSession,
  });
  const { pluginOAuth, pluginShared, plugins, pluginApply, pluginInspector, pluginUpdates, pluginCatalogs } = wirePlugins({
    config, store, bus, broker, harnesses, logins, secrets, sshKeys, terminals, terminalBackends, authored,
    inspect, memory, attention, chatMessenger, runner, pause, overrides, pluginTools, pluginCleanups,
    instance,
    secretRefresher: () => secretRefresher,
  });
  // Bus-driven (presence + pausing during traces) and otherwise idle until a
  // viewer connects; started with the other watchers in `start()`.
  const browserPreview = new BrowserPreviewService({
    bus,
    browserProcess: (d) => browserProcessOwner(processTracker, d),
  });
  const { chatCompletionNotices, terminalExitNotices } = wireSpawning({
    store, bus, broker, terminals, chatMessenger, overrides, hasPendingWork,
    ensureSession: openSession,
  });
  attachToBroker({
    store, broker, resume, prRegistry, prReviewWatcher, chatMessenger, plugins, browserPreview,
    projectConfig, scheduleRunner, processTracker, resources, resourceHistory, chatProcesses, chatCompletionNotices, chatWakes,
    createChat: startChat,
    ensureSession: openSession,
  });

  const secretRefresher: SecretRefresher = new SecretRefresher({
    projectConfig,
    broker,
    runner,
    pluginMcpServersUsing: (name) => pluginMcpServersUsingSecret(plugins.mcpServers(), name),
  });
  // A secret saved by the OTHER instance (they share config/) refreshes this
  // one's consumers too; our own saves are refreshed by whoever made them.
  secrets.onExternalChange((keys) =>
    void secretRefresher.refresh(keys).catch(log.swallow("secret refresh failed", { count: keys.length })));

  const lifecycle = createLifecycle({
    store, bus, harnesses, accountLogins, broker, secrets, sshKeys, terminals, terminalBackends,
    memory, memoryCommitter, projectConfig, title, checkpoints, worktreeDetector, worktreeReaper,
    retention, runner, processTracker, resourceHistory, notifier, webhooks, eventFeed, chatStream, push, attention,
    home, release, resume, restartResume, pause, chatMessenger, chatCompletionNotices,
    browserPreview, plugins, pluginUpdates, pluginCatalogs, metrics, metricsBackfill, metricsReader,
    limitSampler, prReviewWatcher, issueWatcher, scheduleRunner, chatWakes, prRegistry, mcpPlacement,
    refreshKnownChats, procTableReader, tokenBackfill, pluginCleanups, pluginShared,
    terminalExitNotices, prFlowCollector, workflowRunWatcher,
  });

  const services: Services = {
    config,
    store,
    bus,
    harnesses,
    logins,
    accountLogins,
    managerMcp,
    broker,
    secrets,
    sshKeys,
    issues,
    artifacts,
    secretRefresher,
    terminals,
    terminalBackends,
    memory,
    authored,
    houseRules,
    claudeMemory,
    slashCommands,
    memoryCommitter,
    memoryHistory,
    projectConfig,
    projectConfigArchive,
    inspect,
    title,
    checkpoints,
    worktrees,
    worktreeDetector,
    worktreeReaper,
    retention,
    git,
    growth,
    projectPulse,
    commitMessage,
    runner,
    processes,
    chatProcesses,
    processTracker,
    resources,
    resourceHistory,
    github,
    ci,
    notifier,
    webhooks,
    eventFeed,
    chatStream,
    push,
    attention,
    home,
    release,
    resume,
    failover,
    chatMessenger,
    channelChats,
    chatSummaries,
    chatCompletionNotices,
    browserPreview,
    plugins,
    pluginApply,
    pluginInspector,
    pluginUpdates,
    pluginCatalogs,
    pluginOAuth,
    fileIndex,
    fsExplorer,
    metrics,
    metricsBackfill,
    tokens,
    limits,
    metricsReader,
    limitSampler,
    trunkSync,
    prReviewWatcher,
    workflowRunWatcher,
    issueWatcher,
    scheduleRunner,
    chatWakes,
    prRegistry,
    prFlowCollector,
    restartResume,
    pause,

    start: lifecycle.start,
    warm: lifecycle.warm,
    dispose: lifecycle.dispose,
  };

  return services;
}
