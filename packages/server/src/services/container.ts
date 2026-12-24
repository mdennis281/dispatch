/**
 * Service container — the single wiring seam the routes/WS layer builds on.
 *
 * `createServices()` constructs (or accepts injected fakes for) every backend
 * service off one shared {config, store, bus} context, plus the cross-cutting
 * background wiring:
 *   - AttentionQueue aggregates the global needs-input inbox off the bus.
 *   - Notifier fires optional outbound webhooks on attention events.
 *   - RunnerService.reconcile() marks dead subApp runners stopped at boot.
 *   - an auto-checkpoint subscriber snapshots a chat's worktree after each
 *     assistant message (best-effort) so `rollback` has a code point to restore.
 *
 * Tests pass fully-formed fakes via `overrides`; production gets the real
 * execa/SDK-backed services. `start()`/`dispose()` bound the background work.
 */
import { dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import type { ServerConfig } from "../config.js";
import type { Store } from "../store/index.js";
import { readFault } from "../store/read-fault.js";
import { isChatWorking } from "@dispatch/shared";
import { launchAgentTask } from "./agent-tasks.js";
import type { SecretsService } from "./secrets.js";
import type { SshKeysService } from "./ssh-keys/service.js";
import { SecretRefresher } from "./secret-refresh.js";
import type { EventBus } from "../bus.js";
import { createChat, ensureSession, type CreateChatInput } from "./chat-creation.js";
import { spawnChat } from "./chat-spawn.js";
import { ChatMessenger } from "./chat-messenger.js";
import { createIntegrationContext } from "./mcp/integration-context.js";
import { personasFor } from "./personas.js";
import { ChannelChatService } from "./channel-chats.js";
import { ChatSummaryService } from "./chat-summary.js";
import { ChatCompletionNotices } from "./chat-completion-notice.js";
import { TerminalExitNotices } from "./terminal-exit-notice.js";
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
import { type InspectService, installedRootPaths } from "./inspect.js";
import { dispatchPorts } from "../plugins/runner-view.js";
import { TitleService, makeFakeTitleGenerator } from "./title.js";
import type { CheckpointService } from "./checkpoint.js";
import type { WorktreeService } from "./worktree.js";
import type { WorktreeDetector } from "./worktree-detector.js";
import type { WorktreeReaper } from "./worktree-reaper.js";
import type { RetentionService } from "./retention.js";
import { deleteChat } from "./chat-deletion.js";
import type { GitService } from "./git.js";
import type { GrowthService } from "./growth.js";
import type { CommitMessageService } from "./commit-message.js";
import type { RunnerService } from "./runner.js";
import type { ProcessService } from "./processes.js";
import type { ChatProcessService } from "./chat-processes.js";
import type { ProcessTracker } from "./process-tracker.js";
import type { ResourceService } from "./resources.js";
import type { GitHubService } from "./github.js";
import type { CiService } from "./ci.js";
import type { IssueService } from "./issues/service.js";
import type { ArtifactService } from "./artifacts.js";
import { IssueWatcher } from "./issue-watcher.js";
import { ScheduleRunner } from "./schedule-runner.js";
import { Notifier } from "./notifier.js";
import { WebhookService } from "./webhooks.js";
import { EventFeedService } from "./event-feed.js";
import { ChatStreamService } from "./chat-stream.js";
import { PushService } from "./push.js";
import { AttentionQueue } from "./attention.js";
import { HomeService } from "./home.js";
import { snapshotOfLimits } from "./usage-read.js";
import { ReleaseService } from "./release.js";
import { ResumeScheduler } from "./resume-scheduler.js";
import { FailoverService } from "./failover.js";
import { readRunOutcome } from "./run-outcome.js";
import { RestartResumeService } from "./restart-resume.js";
import { PauseService } from "./pause.js";
import { TrunkSyncService } from "./trunk-sync.js";
import { PrReviewWatcher } from "./pr-review-watcher.js";
import { PrRegistry } from "./pr-registry.js";
import {
  armPrWatch, brokerPrCatalog, discoverOpenPrs, nudgeRequestedReview, reviewerFor, reviewPolicyFor,
} from "./pr-review-hooks.js";
import { spawnIssueChat, spawnReviewer, spawnScheduledRun, type LaunchTask } from "./unattended-chats.js";
import { createLifecycle } from "./wiring/lifecycle.js";
import { wireProcesses } from "./wiring/processes.js";
import { wireProjectConfig } from "./wiring/project-config.js";
import { wireTerminals } from "./wiring/terminals.js";
import { wireUsageLedger } from "./wiring/usage.js";
import { wireWorkspace } from "./wiring/workspace.js";
import { wireWorktrees } from "./wiring/worktrees.js";
import { chatNestingDepth } from "./chat-nesting.js";
import { chatFamily, memoizedChatLister, chatTree, type ChatTreeDeps } from "./chat-tree.js";
import { FileIndexService } from "./file-index.js";
import type { MetricsService } from "./metrics.js";
import type { MetricsBackfill } from "./metrics-backfill.js";
import type { TokenLedger } from "./metrics-tokens.js";
import { MetricsReader } from "./metrics-reader.js";
import { LimitLedger } from "./limit-ledger.js";
import { LimitSampler } from "./limit-sampler.js";
import { FsExplorerService } from "./fs-explorer.js";
import { HarnessRegistry } from "../harness/index.js";
import { ProviderLogins } from "./provider-logins.js";
import { AccountLogins } from "./account-login.js";
import { ManagerMcpBridge } from "./mcp/manager-http.js";
import { PluginService } from "../plugins/service.js";
import { PluginSharedStore, pluginSharedDbPath } from "../plugins/shared-state.js";
import { PluginToolRegistry } from "../plugins/tools.js";
import { findShippedPluginsRoot } from "../plugins/shipped.js";
import { PluginInspector } from "../plugins/inspect/index.js";
import { PluginUpdateWatcher, pluginUpdateHours } from "../plugins/inspect/watcher.js";
import { PluginCatalogService } from "../plugins/inspect/catalogs.js";
import { PluginOAuthService } from "../plugins/oauth.js";
import { pluginMcpServersUsingSecret } from "../plugins/contributions.js";
import { resolveInstance } from "./instance.js";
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
  /** One-shot AI commit messages drafted from the staged diff. */
  commitMessage: CommitMessageService;
  runner: RunnerService;
  processes: ProcessService;
  /** Per-chat process totals for the sidebar, and the manual reap behind them. */
  chatProcesses: ChatProcessService;
  processTracker: ProcessTracker;
  resources: ResourceService;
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
  /** Polls enrolled projects' trackers and starts a chat per batch of new issues. */
  issueWatcher: IssueWatcher;
  /** Fires each project's `.dispatch/schedules/` as a fresh chat on its cron. */
  scheduleRunner: ScheduleRunner;
  /** The tracked-PR catalog — the Workspace view's third registry. */
  prRegistry: PrRegistry;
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
  const harnesses = overrides.harnesses ?? new HarnessRegistry();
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
  const { pluginCleanups, terminalBackends, sshKeys, terminals, mcpPlacement } = wireTerminals({
    config, store, bus, overrides,
    projectConfig: () => projectConfig,
    git: () => git,
    plugins: () => plugins,
  });
  const { metrics, metricsBackfill, tokens, tokenBackfill } = wireUsageLedger({ store, overrides });
  const {
    secrets, projectConfig, memory, authored, agentContextFor, houseRules, claudeMemory, slashCommands,
    memoryCommitter, memoryHistory, projectConfigArchive, inspect,
  } = wireProjectConfig({ config, store, bus, overrides, trunkSync: () => trunkSync });
  const {
    github, ci, issues, artifacts, worktrees, git, growth, commitMessage, runner, processes,
  } = wireWorkspace({
    store, bus, harnesses, projectConfig, secrets, sshKeys, terminals, overrides,
    processTracker: () => processTracker,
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
    });
  const { procTableReader, refreshKnownChats, processTracker, chatProcesses, resources } = wireProcesses({
    store, broker, terminals, processes, overrides,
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
  const { checkpoints, worktreeDetector, worktreeReaper, retention } = wireWorktrees({
    store, bus, broker, worktrees, terminals, runner, artifacts, overrides,
    deleteChat: (chatId) => deleteChat(services, chatId),
  });
  const notifier = overrides.notifier ?? new Notifier({ bus, store });
  // Outbound webhooks. Same seam as the notifier — a bus consumer whose only
  // side effect is an HTTP POST — plus the completion notice's settle rule for
  // the derived `chat-settled`, which is why it reads the broker's live status
  // and pending work rather than trusting the raw `idle` edge.
  // The half of the settle rule that is a FACT, not elapsed time: a queued message,
  // a parked peer message or a chat between accounts is a turn about to open.
  const hasPendingWork = (chatId: string): boolean =>
    broker.hasPendingWork(chatId) || chatMessenger.hasPending(chatId) || resume.isRecovering(chatId);
  const webhooks =
    overrides.webhooks ??
    new WebhookService({
      bus,
      store,
      getStatus: (chatId) => broker.getStatus(chatId),
      hasPendingWork,
    });
  // The integration event feed: the pull-side twin of the webhooks, for a
  // connector that can only make tool calls. Same settle inputs, same reason.
  const eventFeed =
    overrides.eventFeed ??
    new EventFeedService({
      bus,
      db: store.stateDb,
      store,
      getStatus: (chatId) => broker.getStatus(chatId),
      hasPendingWork,
    });
  // The integration chat stream. Same settle inputs as the feed, for its
  // `settled` frame; it buffers in-flight text for every chat, watched or not,
  // because a dropped caller reconnects to a chat nobody else is watching.
  const chatStream =
    overrides.chatStream ??
    new ChatStreamService({
      bus,
      store,
      getStatus: (chatId) => broker.getStatus(chatId),
      hasPendingWork,
    });
  // Web Push. The keypair goes in the CONFIG root (shared, and regenerating it
  // would silently invalidate every phone's subscription); the registry goes in
  // the per-instance DATA root, so a dev server never pushes to devices that
  // registered against the installed app. See services/push.ts.
  const push =
    overrides.push ??
    new PushService({
      bus,
      configDir: config.configDir ?? config.dataDir,
      dataDir: config.dataDir,
      onError: (err) => log.warn("web push failed", { err }),
    });
  const attention = overrides.attention ?? new AttentionQueue({ bus });
  // The homepage rollup. Reads the ledger and the (already in-memory) chat
  // records; spawns nothing. See `home.ts` for why it is cached rather than
  // computed per request.
  const home = overrides.home ?? new HomeService({ store, metrics, attention });
  // Limit history, and the header meter's live feed. Every provider that
  // declares `usageLimits` is read on one adaptive schedule through
  // `Harness.readLimits`, and each good read fans out to every tab as
  // `usage-update` — one read per account, however many tabs are open. There
  // is no Claude poller here any more: it is the Claude harness's own, so an
  // install that never uses Claude never calls Anthropic (#425).
  const limits = new LimitLedger(store.stateDb);
  const limitSampler = new LimitSampler({
    ledger: limits,
    harnesses,
    settings: () => store.getSettings(),
    onRead: (sub, read) => bus.publish({ type: "usage-update", usage: snapshotOfLimits(sub, read) }),
  });
  // A turn that just spent from an account is the best reason to look at that
  // account's windows again; the sampler's floor keeps it to one read per
  // five minutes however many turns run.
  tokens.onRecord = (lines) => {
    for (const id of new Set(lines.map((l) => l.subscriptionId))) limitSampler.nudge(id);
  };
  const metricsReader = new MetricsReader({
    db: store.stateDb,
    metrics,
    tokens,
    limits,
    useWorker: overrides.metricsWorker ?? !process.env.VITEST,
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
  // Usage-limit auto-resume. Constructed AFTER the broker (it sends through it)
  // and hooked back in below, since a limit is only visible on the broker's
  // errored turn-end. `send` goes through the same lazy session path the routes
  // use — by the time a limit lifts the subprocess is long gone.
  // Falling back to another login when one runs out, which the scheduler
  // prefers over waiting a window out. `switchTo` is the broker's own account
  // move — the one the composer's account picker calls — so a failover and a
  // hand switch cannot diverge in how they carry (or hand off) the session.
  const failover =
    overrides.failover ??
    new FailoverService({
      store,
      bus,
      harnesses,
      switchTo: (chatId, subscriptionId) => broker.setSubscription(chatId, subscriptionId),
      logins,
    });
  const resume =
    overrides.resume ??
    new ResumeScheduler({
      store,
      bus,
      send: async (chatId, text, parts) => {
        await ensureSession(services, chatId);
        await broker.sendMessage(chatId, text, { parts });
      },
      failover,
    });
  broker.onTurnError = (chatId, reason, hit) => {
    void resume.onTurnError(chatId, reason, hit).catch(log.swallow("auto-resume arm failed", { chatId }));
  };
  // Auto-resume across a DELIBERATE restart — an update, `app:stop`, Settings →
  // Stop. Same lazy-session `send` as above for the same reason. `interrupt`
  // rather than `stop` backs the undo button: taking back a continuation we sent
  // must not also tear down a session the human may now want to steer by hand.
  const restartResume =
    overrides.restartResume ??
    new RestartResumeService({
      store,
      bus,
      send: async (chatId, text, opts) => {
        await ensureSession(services, chatId);
        await broker.sendMessage(chatId, text, opts ?? {});
      },
      interrupt: async (chatId) => {
        await broker.interrupt(chatId);
      },
    });
  const pause = new PauseService({
    broker,
    file: store.pauseFile(),
    // Intersected with THIS instance's chats. The process scan is machine-wide
    // and attributes by a per-chat marker, so its tally includes the chats of the
    // other instance running beside this one — a dev build's Pause must not reach
    // over and kill stable's shells. Seen on the first live run of this.
    chatsWithProcesses: async () => {
      const [counts, chats] = await Promise.all([chatProcesses.counts(), store.listChats()]);
      const mine = new Set(chats.map((c) => c.id));
      return Object.keys(counts.byChat).filter((id) => mine.has(id));
    },
    // The same reap as `POST /api/chats/processes/kill`, except that the
    // session stop keeps what is queued behind the pause — see
    // `stopKeepingQueued` for why a plain `stop()` would lose it. No settle
    // loop afterwards: `release` awaits the shell kills and drops the dead
    // pids from the tracker itself. (The loop it replaces re-scanned up to
    // twenty times.)
    killChat: async (chatId) => {
      await chatProcesses.release([chatId], (id) => broker.stopKeepingQueued(id));
    },
    send: async (chatId, text, opts) => {
      await ensureSession(services, chatId);
      await broker.sendMessage(chatId, text, opts);
    },
  });
  // A merged PR means the trunk moved. Under the `review` profile the primary
  // checkout is never worked in, so nothing else would ever advance it — and the
  // next worktree cut from a stale base inherits the drift. Fires both for merges
  // we perform and for ones `watch_pr` observes the auto-merge job performing.
  const trunkSync =
    overrides.trunkSync ?? new TrunkSyncService({ store, bus, projectConfig });
  github.onMerged = ({ chatId }) => {
    void trunkSync.syncForChat(chatId, "merge").catch(log.swallow("trunk sync failed", { chatId }));
  };
  // Review activity → the Attention Queue, and a nudge for the chat that OWNS the
  // PR. `watch_pr` only notices while an agent keeps calling it; the run that
  // motivated this stopped calling after one "no CI checks configured" reply and
  // then missed two rounds of review comments entirely. This is the half that
  // doesn't depend on anybody remembering to ask.
  // The PR catalog: rows for every tracked PR, fed by the one poll body. It owns
  // no timer — the sweep below and `watch_pr` both hand it what they read, which
  // is what keeps the app's picture of a PR and the agent's the same picture.
  const prRegistry =
    overrides.prRegistry ??
    new PrRegistry({
      store,
      bus,
      poll: (repo, number) => github.pollPrState(repo, number),
    });
  // Every `watch_pr` poll lands in the catalog too. An agent watching its PR
  // polls far more tightly than the background sweep can afford to; before this
  // that answer was read once and discarded.
  broker.onPrSnapshot = (chatId, snapshot) => {
    void prRegistry.record(snapshot, { chatId }).catch(log.swallow("PR snapshot record failed", { chatId }));
  };
  broker.prRegistry = brokerPrCatalog(prRegistry);
  const prReviewWatcher =
    overrides.prReviewWatcher ??
    new PrReviewWatcher({
      store,
      bus,
      github: {
        pollPrState: (repo, n) => github.pollPrState(repo, n),
      },
      registry: prRegistry,
      discover: () => discoverOpenPrs({ store, github }),
      // Same lazy-session path the ResumeScheduler uses — by the time a review
      // round lands, the chat's subprocess is long gone.
      resume: async (chatId, text, parts) => {
        await ensureSession(services, chatId);
        await broker.sendMessage(chatId, text, { parts });
      },
      // A chat that's mid-turn is already working (quite possibly inside
      // `watch_pr`); it gets the badge and nothing more.
      isBusy: (chatId) => {
        const status = broker.getStatus(chatId);
        return (
          status === "running" || status === "waiting" || status === "awaiting-input"
        );
      },
      // Dispatch's own reviewer. Resolving the policy needs the project record
      // and spawning needs the whole task launcher, so both live here rather
      // than widening the watcher — which stays a thing that notices, and hands
      // off what to do about it.
      reviewAgent: {
        policyFor: (projectId) => reviewPolicyFor(store, projectId),
        spawn: (input) => spawnReviewer({ store, launchTask }, input),
      },
    });
  const issueWatcher =
    overrides.issueWatcher ??
    new IssueWatcher({
      store,
      bus,
      configFor: (projectId) => projectConfig.getIssues(projectId),
      trackerFor: (projectId) => issues.forProject(projectId),
      chatExists: async (chatId) => !!(await store.getChat(chatId)), // strict: a reject keeps the claim
      // Only the INSTALLED app polls. Stable and dev share config/ (both would
      // see a project enrolled) but not data/ (neither sees the other's
      // claims), so a dev checkout polling too would race stable for every
      // issue. `release.supported` is "this payload came from a release", which
      // is exactly the installed/dev line. The env var is the escape hatch for
      // exercising the watcher from a checkout on purpose.
      active: () => {
        const forced = process.env.DISPATCH_ISSUE_WATCHER;
        if (forced === "1" || forced === "true") return true;
        if (forced === "0" || forced === "false") return false;
        return release.supported;
      },
      spawn: (input) => spawnIssueChat({ launchTask }, input),
    });
  const scheduleRunner =
    overrides.scheduleRunner ??
    new ScheduleRunner({
      store,
      schedulesFor: (projectId) => projectConfig.getSchedules(projectId),
      // Same line as the issue watcher, for the same reason: stable and dev
      // load the same `.dispatch/schedules/` but keep separate run state, so a
      // dev checkout firing too would run every schedule twice. The env var is
      // the escape hatch for exercising the timer from a checkout on purpose.
      active: () => {
        const forced = process.env.DISPATCH_SCHEDULES;
        if (forced === "1" || forced === "true") return true;
        if (forced === "0" || forced === "false") return false;
        return release.supported;
      },
      spawn: (input) => spawnScheduledRun({ broker, createChat: startChat, ensureSession: openSession }, input),
    });
  broker.armPrWatch = (chatId, ref) => armPrWatch({ store, prRegistry, prReviewWatcher }, chatId, ref);
  broker.onReviewRequested = (chatId, repo, number) =>
    nudgeRequestedReview({ store, prReviewWatcher }, chatId, repo, number);
  broker.resolveReviewer = (projectId) => reviewerFor(store, projectId);
  // Chat-to-chat messaging (`chat_send`/`chat_ask`/`chat_reply`/`chat_state`),
  // and the substrate the Mission layer is meant to be built on. Constructed
  // here rather than inside the broker for the same reason `spawnChat` is
  // assigned here: reaching a chat that has FINISHED means rebuilding its
  // session through the routes' `ensureSession`, which needs the whole
  // container.
  // The sidebar's two parent edges, as data — chat_tree and chat_state's family.
  const chatTreeDeps: ChatTreeDeps = {
    getChat: (chatId) => store.chatOrNull(chatId),
    // Memoized: chat_state is polled, and every call needs the project's listing.
    listChats: memoizedChatLister((projectId) => store.listChats(projectId)),
    getPrRecord: (key) => store.getPrRecord(key),
  };
  const chatMessenger =
    overrides.chatMessenger ??
    new ChatMessenger({
      bus,
      getChat: (chatId) => store.chatOrNull(chatId),
      ensureSession: async (chatId) => {
        await ensureSession(services, chatId);
      },
      getStatus: (chatId) => broker.getStatus(chatId),
      // The broker's OWN send path, so a peer message is an ordinary turn in
      // every respect but its attribution — same row, same outbox, same
      // steering semantics as anything the human types.
      send: (chatId, text, { peer, channel }) => broker.sendMessage(chatId, text, { peer, channel }),
      // Raw usage, not a pre-rounded percentage: the messenger derives one
      // itself for the harnesses that report only totals.
      getContextUsage: (chatId) => broker.getContextUsage(chatId),
      // `awaiting-input` is the status a chat sits in while a permission card or
      // a question is open in front of the human — the one thing a project
      // manager most needs to know it cannot fix by waiting.
      isBlockedOnHuman: (chatId) => broker.getStatus(chatId) === "awaiting-input",
      getPrRecord: (key) => store.getPrRecord(key),
      family: (chat) => chatFamily(chat, chatTreeDeps),
    });
  broker.messenger = chatMessenger;
  // The external MCP mount: a category server per integration request, built
  // from a context with no self chat. Wired here rather than in the bridge's
  // constructor because it closes over services constructed after it.
  // Late-bound through `services` like `broker.spawnChat`: `createChat` needs
  // the whole container, which is assembled below.
  const channelChats = new ChannelChatService({
    getProject: (id) => store.projectOrNull(id),
    createChat: (input) => createChat(services, input),
    ensureSession: (chatId) => ensureSession(services, chatId),
    permissionModeOf: (modeId) => broker.permissionModeOf(modeId),
    send: (input) => chatMessenger.send(input),
    getChat: (id) => store.chatOrNull(id),
    interrupt: (chatId) => broker.interrupt(chatId),
    // The sidebar reap (`POST /api/chats/processes/kill`): `broker.stop` owns
    // only the provider's subtree — shells are separate roots, and Codex
    // launches MCPs from its shared app-server. `release` covers all three.
    release: async (chatId) => {
      await chatProcesses.release([chatId], (id) => broker.stop(id));
    },
    archive: async (chatId, archived = true) => {
      const saved = await store.patchChat(chatId, { archived });
      if (saved) bus.publish({ type: "chat-update", chat: saved });
    },
  });
  const chatSummaries = new ChatSummaryService({ store, harnesses });
  managerMcp.setIntegrationContext((identity) =>
    createIntegrationContext(
      {
        bus,
        store,
        broker,
        inspect,
        messenger: chatMessenger,
        memory,
        memoryHistory,
        issues,
        authored,
        channelChats,
        summaries: chatSummaries,
        getProject: (id) => store.projectOrNull(id),
        listProjects: () => store.listProjects(),
        listPersonas: (projectId) => personasFor(store, authored, projectId),
        events: eventFeed,
        chatTree: (chatId, depth) => chatTree(chatId, chatTreeDeps, depth),
        attention,
        questions: broker,
      },
      identity,
    ),
  );
  // The plugin host. Plugins live in the CONFIG root (shared by both instances,
  // never replaced by an upgrade); their kv rows live in this instance's state
  // database. Everything a plugin can reach goes through the services above —
  // the messenger for sends (never the broker), the queue for attention — so
  // it is constructed after all of them.
  // The OAuth client flow for plugins. Built before the plugin service because
  // the context hands it out as `ctx.oauth`; it looks manifests up through the
  // plugin service lazily (per request), which is why the closure below may
  // name a `const` that is assigned a few lines further down.
  const pluginOAuth: PluginOAuthService =
    overrides.pluginOAuth ??
    new PluginOAuthService({
      store,
      secrets,
      resolve: (id) => plugins.oauthView(id),
      canonicalUrl: async () => (await store.getSettings()).auth?.canonicalUrl,
    });
  // `ctx.instance`. Read once, on first use rather than at construction, so a
  // test container that never activates a plugin writes no instance.json. A
  // failure leaves `ctx.instance` absent rather than failing the activation.
  let instance: ReturnType<typeof resolveInstance> | null | undefined;
  const currentInstance = () => {
    if (instance === undefined) {
      try {
        instance = resolveInstance({ dataDir: config.dataDir, ...(base.dev ? { dev: true } : {}) });
      } catch (err) {
        log.error("instance identity unavailable; plugins get no ctx.instance", { err });
        instance = null;
      }
    }
    return instance ?? undefined;
  };
  // `ctx.shared`: one database in the CONFIG root, shared with the other
  // instance on this machine. Opened lazily on first use. A config with no
  // directory at all (the container tests' bare `{ maxActiveSessions }`) has
  // nowhere to put the file, so its plugins get no `ctx.shared`.
  const sharedRoot = config.configDir ?? config.dataDir;
  const pluginShared = sharedRoot ? new PluginSharedStore(pluginSharedDbPath(sharedRoot)) : undefined;
  const plugins: PluginService =
    overrides.plugins ??
    new PluginService({
      configDir: config.configDir ?? config.dataDir,
      // Codex and goose. Resolved from this module, so a test container that
      // builds its own `PluginService` override never loads them by accident.
      shippedRoot: findShippedPluginsRoot(),
      store,
      context: {
        bus,
        secrets,
        // A plugin's `ctx.secrets.set/delete` refreshes consumers exactly as a
        // save from the Secrets pane does. A thunk: the refresher is built
        // further down, once the runner and broker it drives exist.
        refreshSecrets: (keys) => secretRefresher.refresh(keys),
        instance: currentInstance,
        // `ctx.runner.reservedPorts()`: this instance's port, and the installed
        // one's as its launcher wrote it — it scans up from 4318 when that is
        // taken, so the default alone can name the wrong port. Read per call:
        // the other instance comes and goes.
        dispatchPorts: async () => {
          const runtime = join(dirname(installedRootPaths().dataDir), "runtime.json");
          const stablePort = await readFile(runtime, "utf8")
            .then((raw) => (JSON.parse(raw) as { port?: unknown }).port)
            .catch(() => undefined);
          return dispatchPorts({
            ownPort: config.port,
            ...(typeof stablePort === "number" ? { stablePort } : {}),
          });
        },
        inspect,
        memory,
        attention,
        messenger: chatMessenger,
        broker,
        approvals: broker,
        tools: pluginTools,
        sharedState: pluginShared,
        pluginOAuth,
        // Announced on the bus either way: a chat's provider-unavailable state
        // is derived from the registered list, so an open tab re-reads it here
        // and a chat on a plugin that was just re-enabled recovers without a
        // reload (#426).
        providers: {
          register: (harness, descriptor) => {
            harnesses.register(harness, descriptor);
            bus.publish({ type: "providers-changed" });
            // Learn its login in the background, before anyone sends: a probe
            // only for a provider that is registered, so a disabled plugin's
            // CLI is never spawned (#422).
            void logins.refresh(harness.kind)
              .catch(log.swallow("provider login probe failed", { harness: harness.kind }));
          },
          unregister: async (kind) => {
            await harnesses.unregister(kind);
            logins.forget(kind);
            bus.publish({ type: "providers-changed" });
          },
        },
        terminals: terminalBackends,
        terminalRuns: terminals,
        ssh: sshKeys,
      },
      // Plugin processes run through the SAME runner as sub-apps — port
      // allocation, log ring, env quarantine, `stopAll()` at shutdown.
      runner,
      cleanups: pluginCleanups,
      // What `reconcile` is told: every chat, with the backend its terminals
      // go to by default, so a terminal plugin can tell its own chats apart.
      liveChats: async () =>
        (await store.listChats()).map((c) => {
          const backend = terminalBackends.defaultBackendOf(c);
          return {
            id: c.id,
            projectId: c.projectId,
            ...(c.archived ? { archived: true } : {}),
            ...(backend ? { terminalBackend: backend } : {}),
          };
        }),
    });
  // The `plugin` scope and the plugin mode/MCP homes. Wired after the fact
  // because both consumers were constructed before the host existed; until
  // this line they behave as if no plugin were installed, and `GET /api/modes`
  // and the broker read these live so a toggle in Settings takes effect on the
  // next session without a restart.
  authored.setPluginSource(plugins);
  broker.plugins = plugins;
  const pluginInspector: PluginInspector =
    overrides.pluginInspector ??
    new PluginInspector({
      configDir: config.configDir ?? config.dataDir,
      hostInfo: (id) => plugins.get(id),
      noteInstalled: (id) => plugins.noteInstalled(id),
      recordSource: (id, source) => plugins.recordSource(id, source),
      dependencyNodes: () => plugins.dependencyNodes(),
    });
  const pluginUpdates: PluginUpdateWatcher =
    overrides.pluginUpdates ??
    new PluginUpdateWatcher({
      inspector: pluginInspector,
      list: () => plugins.list(),
      notice: (level, text) => bus.publish({ type: "notice", level, text }),
      intervalHours: pluginUpdateHours(),
    });
  const pluginCatalogs: PluginCatalogService =
    overrides.pluginCatalogs ??
    new PluginCatalogService({
      inspector: pluginInspector,
      settings: { get: () => store.getSettings(), update: (fn) => store.updateSettings(fn) },
      // Per-instance: a cache, and the data dir is the one that is ours alone.
      // Memory-only when there is none (container.test boots without one).
      ...(config.dataDir ? { cacheFile: join(config.dataDir, "plugin-catalogs.json") } : {}),
      // Same cadence as update checks — one knob for "how often may Dispatch
      // fetch from plugin hosts".
      intervalHours: pluginUpdateHours(),
    });
  // Bus-driven (presence + pausing during traces) and otherwise idle until a
  // viewer connects; started with the other watchers in `start()`.
  const browserPreview = new BrowserPreviewService({
    bus,
    browserProcess: (d) => browserProcessOwner(processTracker, d),
  });
  // What `request_browser_takeover` checks before it puts a card up: a card
  // for a browser nobody can open is a card the human can only dismiss.
  broker.browserPreviewStatus = (chatId) => browserPreview.status(chatId);
  // "A chat you spawned finished a run" — armed by `broker.spawnChat` below,
  // found again after a restart through `Chat.notifyChatId`, delivered over the
  // messenger above. Disposed in `dispose()` so a pending notice is not a
  // reason the process stays up.
  const noticeGate = overrides.noticeGate;
  const chatCompletionNotices =
    overrides.chatCompletionNotices ??
    new ChatCompletionNotices({
      bus,
      gate: noticeGate,
      // Strict: `lookup` caches "reports to nobody" but asks again after a rejection.
      getTarget: async (chatId) => (await store.getChat(chatId))?.notifyChatId,
      // A parent parked in wait_for_chat / chat_ask on the child is handed the
      // outcome by that call; the notice would be the same news twice.
      isWaitingOn: (waiter, chatId) => broker.isWaitingOn(waiter, chatId),
      // Re-read after the settle window, so a child that only LOOKED finished
      // — `onTurnEnd` publishes `idle` before flushing whatever was queued
      // during the turn — is not announced as done mid-flight.
      getStatus: (chatId) => broker.getStatus(chatId),
      hasPendingWork,
      getTitle: async (chatId) => (await store.chatOrNull(chatId))?.title,
      getOutcome: (chatId, status) => readRunOutcome(store, chatId, status),
      send: ({ from, to, message }) =>
        // `queue`, never `interrupt`: a parent mid-turn on something else must
        // not have that turn derailed by news it did not ask for right now.
        chatMessenger.send({ from, to, message, delivery: "queue" }),
    });
  // chat_ask returns on the reply, mid-turn, and deregisters its wait before
  // the child is at rest — so the notice is told about answers directly.
  chatMessenger.onAnswered?.(({ asker, answerer }) => chatCompletionNotices.noteAnswered(answerer, asker));
  // "Your background command finished" — so a chat that started a long job
  // with `terminal({ background: true })` can end its turn and be woken,
  // instead of guessing a duration and sleeping on it. Straight to the broker
  // rather than over the messenger: this is the app speaking to a chat about
  // its OWN shell, not one chat to another, so there is no sender to admit.
  const terminalExitNotices = new TerminalExitNotices({
    onBackgroundEnd: (fn) => terminals.onBackgroundEnd?.(fn) ?? (() => {}),
    gate: noticeGate,
    isMidTurn: (chatId) => isChatWorking(broker.getStatus(chatId)),
    send: async (chatId, text, parts) => {
      await ensureSession(services, chatId);
      // `steer`, NOT `queue` — it used to be `queue`, and that is what made a
      // quarter of these wakes pointless. A command that ends while its chat is
      // mid-turn (the dev server the agent just stopped, the install it kicked
      // off and moved past) was held until the turn ENDED and then opened a
      // whole new turn to report it, after the agent had already written its
      // summary; 266 of 1013 in a week, nearly every reply "that's the one I
      // stopped myself". Steered, the agent hears it inside the turn that is
      // still running, the way it hears its own tool results. On an idle chat
      // the modes are identical: it starts a turn.
      //
      // `keepPendingQuestions`: a send normally declines an open question card
      // as an implicit "the human answered with a message instead". This is
      // not the human, and must not dismiss a question still waiting on them.
      await broker.sendMessage(chatId, text, { parts, sendMode: "steer", keepPendingQuestions: true });
    },
  });
  // The nesting walk needs BOTH parent edges, and the reviewer one is a PR
  // record rather than a chat field — so it is assigned here, where the store
  // is, for the same reason `spawnChat` below is.
  broker.chatNestingDepth = (chatId) =>
    chatNestingDepth(chatId, {
      getChat: (id) => store.chatOrNull(id),
      prAuthorChatId: (key) =>
        store
          .getPrRecord(key)
          .then((row) => row?.chatId ?? null)
          .catch(readFault("PR record", { pr: key })),
    });
  broker.spawnChat = (input) =>
    spawnChat({ store, broker, chatCompletionNotices, createChat: startChat, ensureSession: openSession }, input);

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
    retention, runner, processTracker, notifier, webhooks, eventFeed, chatStream, push, attention,
    home, release, resume, restartResume, pause, chatMessenger, chatCompletionNotices,
    browserPreview, plugins, pluginUpdates, pluginCatalogs, metrics, metricsBackfill, metricsReader,
    limitSampler, prReviewWatcher, issueWatcher, scheduleRunner, prRegistry, mcpPlacement,
    refreshKnownChats, procTableReader, tokenBackfill, pluginCleanups, pluginShared,
    terminalExitNotices,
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
    commitMessage,
    runner,
    processes,
    chatProcesses,
    processTracker,
    resources,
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
    issueWatcher,
    scheduleRunner,
    prRegistry,
    restartResume,
    pause,

    start: lifecycle.start,
    warm: lifecycle.warm,
    dispose: lifecycle.dispose,
  };

  return services;
}
