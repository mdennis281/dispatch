/**
 * SessionBroker — the CORE of Dispatch.
 *
 * Owns `Map<chatId, LiveSession>`. Each LiveSession drives one provider
 * runtime through its {@link HarnessSession} adapter — Claude Code, Codex,
 * goose, whatever a plugin registers — so N chats run out-of-process and Node
 * stays responsive. Per chat we run a small state machine:
 *
 *     idle → running → awaiting-input → running → done/error
 *              ↑___________(next turn)___________|
 *
 * Responsibilities:
 *  - Feed + steer a live session (per-chat FIFO input queue, mid-run injection).
 *  - Route the runtime's permission prompts to the host as `permission-request`
 *    events + a global AttentionItem, and hold the tool until
 *    `resolvePermission(...)`.
 *  - Forward the runtime's events (assistant text/thinking, tool_use,
 *    tool_result, turn end) as WsServerEvents AND persist them to the Store
 *    JSONL transcript.
 *  - Map UI mode/effort → the runtime's permission mode / reasoning effort.
 *  - Enforce a configurable cap on concurrently-ACTIVE sessions (Settings →
 *    Context, falling back to `DISPATCH_MAX_ACTIVE_SESSIONS`, then 6); over the
 *    cap, new turns park in a visible `queued` state and drain in FIFO order.
 *  - Emit AttentionItems when a turn completes (idle) or the session ends (done).
 *
 * The harness registry, id generator, and clock are injectable so tests can
 * script a runtime without the real subprocess or network.
 */
import { McpPortLeaseService } from "./mcp-session.js";
import { placedMcpNote } from "./mcp/placement-session.js";
import { McpPrewarmService } from "./mcp-prewarm.js";
import { createHash } from "node:crypto";
import {
  type PluginApprovalDecision,
} from "@dispatch/shared";
import { DISPATCH_INPUT_SUBTYPE, guardRecoveryInput, withRuntimeMcpReport, type SentContext } from "@dispatch/shared";
import {
  compactCommand,
  compactedText,
  normalizeCompactFocus,
  oneLineFocus,
  perModelThreshold,
} from "@dispatch/shared";
import { nanoid } from "nanoid";
import type {
  Chat,
  PauseState,
  SchedulerSnapshot,
  Project,
  PermissionMode,
  Effort,
  ChatStatus,
  AgentActivity,
  PermissionRequest,
  ChatMessage,
  MessagePart,
  SendMode,
  McpServerConfig,
  ContextUsage,
  WorkflowExemption,
  WorkflowExemptionScope,
  HarnessKind,
  QueueEntryKind,
} from "@dispatch/shared";
import {
  GLOBAL_MODE_ID,
  isGlobalProject,
  isProtectedMode,
  DEFAULT_MAX_ACTIVE_SESSIONS,
  parseMcpToolName,
  DEFAULT_IDLE_SESSION_MINUTES,
  isPrSettledIdle,
  type SecretScope,
  resolveWorkflow,
  type ResolvedAgentContext,
} from "@dispatch/shared";
import type { AppSettings, Store } from "../store/index.js";
import type { EventBus } from "../bus.js";
import type { TerminalService } from "./terminal.js";
import type { MemoryService } from "./memory.js";
import { classifyTool } from "./metrics-classify.js";
import { ActivityTracker, MAIN_ACTOR } from "./metrics-activity.js";
import type { MemoryHistoryService } from "./memory-history.js";
import type { GitHubService } from "./github.js";
import type { RunnerService } from "./runner.js";
import type { WorktreeService } from "./worktree.js";
import {
  createManagerMcpServers,
  type ManagerAskResult,
  type ManagerHumanReviewResult,
  type ManagerBrowserTakeoverResult,
  type SpawnChatConsent,
  type SpawnChatRequest,
  type SpawnChatTarget,
  type ManagerMcpSecrets,
  type ManagerSecretDeleteResult,
  type ManagerSecretRequestResult,
} from "./mcp/manager-mcp.js";
import { expandSecretsInMcpServers, type SecretsService } from "./secrets.js";
import { type SshKeysService } from "./ssh-keys/service.js";
import type { IssueService } from "./issues/service.js";
import type { ArtifactService } from "./artifacts.js";
import type { SpawnNestingVerdict } from "./chat-nesting.js";
import { PersonaRefused, resolvePersona } from "./personas.js";
import { configPathsFor } from "./config-location.js";
import type { AuthoredConfigService } from "./authored-config.js";
import type { HouseRulesService } from "./house-rules.js";
import type { SlashCommandService } from "./slash-commands.js";
import { inspectCwd } from "./workflow.js";
import type {
  HarnessEvent,
  HarnessAgentSpec,
  HarnessSessionSpec,
} from "../harness/types.js";
import {
  ProviderUnavailableError,
  type Harness,
  type HarnessRegistry,
  type HarnessResolution,
} from "../harness/index.js";
import { accountOf, chatSubscription } from "./subscriptions.js";
import type { ProviderLogins } from "./provider-logins.js";
import type { ManagerMcpBridge } from "./mcp/manager-http.js";
import type { ManagerMcpContext } from "./mcp/manager-mcp.js";
import {
  DEFAULT_EFFORT,
  DEFAULT_MODE_ID,
  findSubscription,
  pinnedIdOf,
  subscriptionFor,
  providerFor,
  providerAvailability,
  PROVIDER_UNAVAILABLE,
  type ProviderUnavailable,
  isReservedServerName,
} from "@dispatch/shared";
import { logger } from "../log.js";
import type {
  BrokerProjectConfig,
  BrokerInspect,
  SessionBrokerAttachments,
  SessionBrokerOptions,
  SessionServices,
} from "./broker/options.js";
import type {
  MessagePriority,
  SendOptions,
  InterruptionSnapshot,
  SessionView,
  SurfacedMemory,
  SessionSetup,
  QueueEntry,
  LiveSession,
  RecordUse,
} from "./broker/live-session.js";
import {
  SELF_GATED_TOOLS,
} from "./broker/cards.js";
import { CardRequests } from "./broker/card-requests.js";
import { beginOpening, dropOutbox, stopStart } from "./broker/cold-start.js";
import { ContextMeter } from "./broker/context-meter.js";
import { buildManagerContext } from "./broker/manager-context.js";
import { McpRefresh } from "./broker/mcp-refresh.js";
import { assembleMcpServers, sentMcpServers } from "./broker/mcp-servers.js";
import { addCompactFocus, addStandingBlocks, leadWithToolMap, PromptBlocks } from "./broker/prompt-blocks.js";
import { OpenCards, type CardHost } from "./broker/open-cards.js";
import { PluginApprovals } from "./broker/plugin-approvals.js";
import { PostureLookup } from "./broker/posture.js";
import { sessionDirs } from "./broker/repo-resolver.js";
import { SecretCards } from "./broker/secret-cards.js";
import { cleanupSkills, exposeSkills } from "./broker/session-skills.js";
import { SlotRules } from "./broker/slot-rules.js";
import { ToolGuards } from "./broker/tool-guards.js";
import { TranscriptMedia } from "./broker/transcript-media.js";
import { restoreUsageBaseline, UsageLedger } from "./broker/usage-ledger.js";
import { terminalChoicesFor } from "./broker/workspace-bindings.js";
import { channelReminder, outboxText, peerReminder, splitAttachments } from "./broker/message-text.js";
import {
  toolPolicyKey,
  BUILTIN_MODE_PERMISSION,
  statusForTool,
  deriveTarget,
} from "./broker/session-policy.js";

// Old import path for what moved to ./broker/.
export type { PermissionActor } from "./broker/cards.js";
export { type SessionDirs, makeDirResolver, makeRepoResolver } from "./broker/repo-resolver.js";
export {
  makePrCreateBinding,
  type SessionPrRegistry,
  freshReviewRoundCap,
  makePrRegistryBinding,
} from "./broker/pr-bindings.js";
export { buildManagerToolsDirective, channelReminder } from "./broker/message-text.js";
export { MCP_REFRESH_WAIT_MS } from "./broker/mcp-refresh.js";
export { BUILTIN_MODE_PERMISSION, statusForTool } from "./broker/session-policy.js";

const log = logger("broker");

/** Statuses in which a turn is in flight — see `setMode`'s deferred restart. */
const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "queued",
  "waiting",
  "awaiting-input",
]);

/**
 * How often the idle sweep looks for sessions past their window.
 *
 * A minute, against a window measured in tens of minutes: the sweep is a cheap
 * map walk, and the granularity only decides how far past its deadline a session
 * can linger. Polling faster would buy nothing a 30-minute window cares about.
 */
const IDLE_SWEEP_MS = 60_000;
/**
 * Statuses a session may be RETIRED from — a turn has settled and the runtime is
 * just sitting there. Also the statuses `idleSince` is stamped on, since a state
 * the sweep can't act on has no deadline worth keeping.
 */
const RETIRABLE_STATUS: ReadonlySet<ChatStatus> = new Set(["idle", "failed"]);

/** Max time `stop()`/`dispose()` waits for a subprocess consume loop to unwind. */
const STOP_TIMEOUT_MS = 5_000;

/** The tracker id of the span a chat holds while it waits to RESUME. */
const RESUME_SLOT_ID = "slot:resume";

/* =============================================================== SessionBroker */

export class SessionBroker {
  private readonly store: Store;
  private readonly bus: EventBus;
  /** What a cleared setting falls back to: the env var, or the shared default.
   *  Captured at construction because that is the only place it can be read
   *  synchronously — see `setCap`. */
  private readonly defaultCap: number;
  /** The cap actually in force. Mutable because it is an app SETTING now, and a
   *  setting you have to restart the server to apply is a restart, not a
   *  setting. */
  private cap: number;
  /** `AppSettings.reviewersSkipCap` — see {@link SlotRules.uncapped}. */
  private reviewersSkipCap = false;
  /** True while `pump` is draining — see the guard there. */
  private pumping = false;
  /** Boot value for the idle window (env/default), the fallback for a cleared setting. */
  private readonly defaultIdleMinutes: number;
  /** Idle window in force, in ms. 0 = the sweep is off. */
  private idleMs: number;
  private idleSweep?: ReturnType<typeof setInterval>;
  private readonly terminals?: TerminalService;
  private readonly terminalBackends?: SessionBrokerOptions["terminalBackends"];
  private readonly pluginTools?: SessionBrokerOptions["pluginTools"];
  private readonly mcpPlacement?: SessionBrokerOptions["mcpPlacement"];
  private readonly memory?: MemoryService;
  private readonly secrets?: SecretsService;
  private readonly sshKeys?: SshKeysService;
  private readonly issues?: IssueService;
  private readonly artifacts?: ArtifactService;
  private readonly memoryHistory?: MemoryHistoryService;
  private readonly authored?: AuthoredConfigService;
  private readonly houseRules?: HouseRulesService;
  private readonly agentContext?: (
    projectId?: string,
  ) => ResolvedAgentContext | Promise<ResolvedAgentContext>;
  private readonly slashCommands?: SlashCommandService;
  private readonly github?: GitHubService;
  private readonly runner?: RunnerService;
  private readonly worktrees?: WorktreeService;
  private readonly projectConfig?: BrokerProjectConfig;
  /** Per-checkout MCP port leases. Built from the store, not injected — it has
   *  no configuration of its own and every session needs it. Public so the
   *  catalog route and the worktree prewarm resolve the SAME leases a session
   *  would, rather than each computing their own answer. */
  readonly mcpPorts: McpPortLeaseService;
  /** Warms the servers those leases belong to. Built here, beside the leases, so
   *  a prewarm and a session can never disagree about which port a checkout got. */
  readonly mcpPrewarm?: McpPrewarmService;
  private readonly harnesses?: HarnessRegistry;
  private readonly logins?: ProviderLogins;
  private readonly managerMcp?: ManagerMcpBridge;
  private readonly inspect?: BrokerInspect;
  private readonly createProject?: (body: Record<string, unknown>) => Promise<Project>;
  // What each of these four is for is on `SessionBrokerOptions`.
  readonly resolveReviewer: SessionBrokerOptions["resolveReviewer"];
  readonly onPrSnapshot: SessionBrokerOptions["onPrSnapshot"];
  readonly prRegistry: SessionBrokerOptions["prRegistry"];
  readonly chatNestingDepth: SessionBrokerOptions["chatNestingDepth"];
  // Set by `attach`, and absent until then. Described on `SessionBrokerAttachments`.
  readonly onTurnError?: SessionBrokerAttachments["onTurnError"];
  readonly armPrWatch?: SessionBrokerAttachments["armPrWatch"];
  readonly onReviewRequested?: SessionBrokerAttachments["onReviewRequested"];
  readonly spawnChat?: SessionBrokerAttachments["spawnChat"];
  readonly messenger?: SessionBrokerAttachments["messenger"];
  readonly plugins?: SessionBrokerAttachments["plugins"];
  readonly browserPreviewStatus?: SessionBrokerAttachments["browserPreviewStatus"];
  private readonly genId: () => string;
  private readonly now: () => number;
  private readonly stopTimeoutMs: number;
  private readonly media: TranscriptMedia;
  private readonly usage: UsageLedger;
  private readonly meter: ContextMeter;
  private readonly guards: ToolGuards;
  private readonly secretCards: SecretCards;
  private readonly mcpRefresh: McpRefresh;
  private readonly posture: PostureLookup;
  private readonly slots: SlotRules;
  private readonly cards: OpenCards;
  private readonly requests: CardRequests;
  private readonly approvals: PluginApprovals;

  private readonly sessions = new Map<string, LiveSession>();
  /**
   * Per chat, a digest of the sent context last written in full and the init
   * row holding it — outlives the LiveSession on purpose, since a resume is a
   * new one; dropped with the chat (`drop`). See `takeSentContext`.
   */
  private readonly lastSentContext = new Map<string, { key: string; rowId: string }>();
  /**
   * Chats parked for a slot — cold starts AND resumes (see {@link QueueEntry}).
   * Not a FIFO: {@link drainQueue} picks by {@link SlotRules.tierOf}, oldest first within
   * a tier. Push order is kept only as the tie-break.
   */
  private queue: QueueEntry[] = [];
  /**
   * The global pause, when one is in force. While set, nothing STARTS a turn:
   * every path that would — a human send, a peer's `chat_send`, a usage-limit
   * resume, a PR review round — reaches `schedule()` and parks as `queued`
   * exactly as if the cap were full. See {@link pauseAll}.
   */
  private pauseState: PauseState | undefined;
  /**
   * Per-project pauses, keyed by project id. The same gate as `pauseState`,
   * applied only to that project's chats — see {@link SlotRules.pauseFor}.
   */
  private projectPauses = new Map<string, PauseState>();
  /** Per-chat pauses, keyed by chat id — the narrowest scope of the same gate. */
  private chatPauses = new Map<string, PauseState>();
  /** Debounce for the `scheduler` broadcast — see {@link publishScheduler}. */
  private schedulerTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(opts: SessionBrokerOptions) {
    this.store = opts.store;
    this.mcpPorts = new McpPortLeaseService(opts.store);
    if (opts.projectConfig) {
      const pc = opts.projectConfig;
      this.mcpPrewarm = new McpPrewarmService({
        getMcpServers: (id: string) => pc.getMcpServers(id) as Record<string, McpServerConfig>,
        expandSecrets: (id, servers) => expandSecretsInMcpServers(servers, opts.secrets?.resolverFor(id)),
        leases: this.mcpPorts,
      });
    }
    this.bus = opts.bus;
    this.defaultCap = Math.max(1, opts.maxActiveSessions ?? DEFAULT_MAX_ACTIVE_SESSIONS);
    this.cap = this.defaultCap;
    this.defaultIdleMinutes = Math.max(
      0,
      opts.idleSessionMinutes ?? DEFAULT_IDLE_SESSION_MINUTES,
    );
    this.idleMs = this.defaultIdleMinutes * 60_000;
    const sweepMs = opts.idleSweepMs ?? IDLE_SWEEP_MS;
    if (sweepMs > 0) {
      this.idleSweep = setInterval(() => {
        this.refreshIdleTimeout();
        this.sweepIdleSessions();
      }, sweepMs);
      // `unref` — a sweep timer must never be the reason the process stays up.
      this.idleSweep.unref?.();
    }
    this.terminals = opts.terminals;
    this.terminalBackends = opts.terminalBackends;
    this.pluginTools = opts.pluginTools;
    this.mcpPlacement = opts.mcpPlacement;
    this.memory = opts.memory;
    this.secrets = opts.secrets;
    this.sshKeys = opts.sshKeys;
    this.issues = opts.issues;
    this.artifacts = opts.artifacts;
    this.memoryHistory = opts.memoryHistory;
    this.authored = opts.authored;
    this.houseRules = opts.houseRules;
    this.agentContext = opts.agentContext;
    this.slashCommands = opts.slashCommands;
    this.github = opts.github;
    this.runner = opts.runner;
    this.worktrees = opts.worktrees;
    this.projectConfig = opts.projectConfig;
    this.harnesses = opts.harnesses;
    this.logins = opts.logins;
    this.managerMcp = opts.managerMcp;
    this.inspect = opts.inspect;
    this.createProject = opts.createProject;
    this.resolveReviewer = opts.resolveReviewer;
    this.onPrSnapshot = opts.onPrSnapshot;
    this.prRegistry = opts.prRegistry;
    this.chatNestingDepth = opts.chatNestingDepth;
    this.genId = opts.deps?.genId ?? (() => nanoid());
    this.now = opts.deps?.now ?? (() => Date.now());
    this.stopTimeoutMs = opts.deps?.stopTimeoutMs ?? STOP_TIMEOUT_MS;
    this.media = new TranscriptMedia({
      store: this.store,
      artifacts: this.artifacts,
      projectForChat: (chatId) => this.projectForChat(chatId),
      genId: this.genId,
    });
    this.usage = new UsageLedger({
      store: this.store,
      metrics: opts.metrics,
      tokens: opts.tokens,
      sessions: this.sessions,
      now: this.now,
    });
    this.meter = new ContextMeter(this.bus);
    this.guards = new ToolGuards({
      bus: this.bus,
      sessions: this.sessions,
      services: () => this.services(),
      askQuestions: (chatId, questions) => this.requests.askQuestions(chatId, questions),
      genId: this.genId,
      now: this.now,
    });
    this.secretCards = new SecretCards({
      store: this.store,
      secrets: this.secrets,
      secretRefresher: opts.secretRefresher,
      projectConfig: this.projectConfig,
      sessions: this.sessions,
      raiseCard: (session, toolName, input, o) => this.cards.handlePermission(session, toolName, input, o),
      requestApproval: (chatId, o) => this.requests.requestApproval(chatId, o),
    });
    this.posture = new PostureLookup({
      store: this.store,
      projectConfig: this.projectConfig,
      plugins: () => this.plugins,
    });
    this.slots = new SlotRules({
      sessions: this.sessions,
      queue: () => this.queue,
      cap: () => this.cap,
      reviewersSkipCap: () => this.reviewersSkipCap,
      pauseState: () => this.pauseState,
      projectPauses: () => this.projectPauses,
      chatPauses: () => this.chatPauses,
    });
    const cardHost: CardHost = {
      bus: this.bus,
      sessions: this.sessions,
      acquireSlot: (chatId, o) => this.acquireSlot(chatId, o),
      setStatus: (session, status, activity) => this.setStatus(session, status, activity),
      emit: (session, message) => this.emit(session, message),
      genId: this.genId,
      now: this.now,
    };
    this.cards = new OpenCards({ ...cardHost, media: this.media, posture: this.posture });
    this.approvals = new PluginApprovals({ ...cardHost, store: this.store, slots: this.slots });
    this.requests = new CardRequests({
      bus: this.bus,
      store: this.store,
      projectConfig: () => this.projectConfig,
      sessions: this.sessions,
      media: this.media,
      slots: this.slots,
      handlePermission: (session, toolName, input, o) => this.cards.handlePermission(session, toolName, input, o),
      sendMessage: (chatId, text, o) => this.sendMessage(chatId, text, o),
      chatNestingDepth: () => this.chatNestingDepth,
    });
    this.mcpRefresh = new McpRefresh({
      store: this.store,
      sessions: this.sessions,
      mcpPorts: this.mcpPorts,
      services: () => this.services(),
      plugins: () => this.plugins,
    });
  }

  /** Hand over what is built around the broker. Called once, before any session starts. */
  attach(late: SessionBrokerAttachments): void {
    Object.assign(this, late);
  }

  /* --------------------------------------------------------- public API */

  /** Register (lazily) a live session for a chat. Idempotent. */
  create(chat: Chat, project?: Project | null, worktreeCwd?: string): SessionView {
    let session = this.sessions.get(chat.id);
    if (!session) {
      session = {
        chatId: chat.id,
        projectId: chat.projectId,
        project: project ?? null,
        worktreeCwd,
        // Placeholders until the first `buildOptions`, which resolves the
        // inherited chain asynchronously — `create` is sync and only has the row.
        modeId: chat.modeId ?? (isGlobalProject(chat.projectId) ? GLOBAL_MODE_ID : DEFAULT_MODE_ID),
        agentId: chat.agentId,
        personaId: chat.personaId,
        effort: chat.effort ?? DEFAULT_EFFORT,
        pins: {
          ...(chat.modeId !== undefined ? { modeId: chat.modeId } : {}),
          ...(chat.effort !== undefined ? { effort: chat.effort } : {}),
          ...(chat.model !== undefined ? { model: chat.model } : {}),
        },
        harnessKind: chat.harness,
        subscriptionId: chat.subscriptionId,
        threadOfTool: new Map(),
        toolTurn: new Map(),
        cardCalls: new Map(),
        guardRecoveries: [],
        explicitInterruptPending: false,
        turnOpen: false,
        sessionId: chat.sessionId,
        usageBaseline: restoreUsageBaseline(chat),
        model: chat.model,
        modelOverride: chat.model,
        status:
          chat.status === "running" ||
          chat.status === "waiting" ||
          chat.status === "queued" ||
          chat.status === "awaiting-input"
            ? "error"
            : (chat.status ?? "idle"),
        // Rebuilt from the record, not carried over: a session created after a
        // restart has no memory of the merge that settled this chat, and without
        // this the green "PR done" dot silently downgraded to plain idle.
        prWatchSettled: isPrSettledIdle(chat) || undefined,
        started: false,
        // Never rebuilt from the record — there is nothing to rebuild it from,
        // and that is the design. See the field's docblock.
        exemptions: [],
        outbox: [],
        pendingSends: [],
        steerListeners: new Set(),
        waitingOn: { chats: new Map(), prs: new Map() },
        reviewOf: chat.reviewOf,
        pendingPermissions: new Map(),
        writeChain: Promise.resolve(),
        turn: 0,
        stopping: false,
        fork: false,
        surfacedMemories: new Set(),
        activity: new ActivityTracker(this.usage.activitySink(chat.id)),
      };
      this.sessions.set(chat.id, session);
      if (
        chat.status === "running" ||
        chat.status === "waiting" ||
        chat.status === "queued" ||
        chat.status === "awaiting-input"
      ) {
        // There is no live process after a restart. Persist the reconciliation,
        // not just the in-memory view, or the next list read keeps resurrecting
        // the stale running state until some unrelated status change occurs.
        session.writeChain = this.store
          .patchChat(chat.id, { status: "error" })
          .then(() => undefined)
          .catch((err) => {
            this.bus.publish({
              type: "error",
              chatId: chat.id,
              message: "failed to persist recovered chat status",
              detail: err instanceof Error ? err.message : String(err),
            });
          });
      }
    }
    return this.view(session);
  }

  /** Re-create a session pointing at the chat's persisted SDK session for resume. */
  resume(chat: Chat, project?: Project | null, worktreeCwd?: string): SessionView {
    this.create(chat, project, worktreeCwd);
    const session = this.sessions.get(chat.id)!;
    if (chat.sessionId) session.resumeSessionId = chat.sessionId;
    return this.view(session);
  }

  /**
   * Send a user message. Starts a turn if the session is idle (subject to the
   * active-session cap → `queued`); injects as steering if a turn is running.
   */
  async sendMessage(
    chatId: string,
    text: string,
    opts: SendOptions | MessagePriority = {},
  ): Promise<void> {
    const session = this.mustGet(chatId);
    // What a mid-turn send DOES, decided before anything is prepared. A parked
    // message must not decline this turn's question cards, must not reset the PR
    // dot and must not be composed against a posture the turn it eventually joins
    // has moved on from — so the request is stashed and every line below is
    // re-run at flush. See `LiveSession.pendingSends`.
    const sendMode: SendMode = (typeof opts === "string" ? undefined : opts.sendMode) ?? "steer";
    if (sendMode !== "steer" && this.slots.isTurnLive(session)) {
      session.pendingSends.push({
        text,
        // The mode is dropped: the flush re-enters this method once the turn has
        // settled, and carrying it through would park the message a second time,
        // forever.
        opts: { ...(typeof opts === "string" ? { priority: opts } : opts), sendMode: undefined },
      });
      // Cutting in is queueing plus a stop — the flush hangs off settlement
      // either way. So an interrupt the provider can't honour (no streaming input,
      // a turn that ended in the same tick) degrades to a queue, and so does one of
      // a turn still starting: a stop there drops messages nobody asked to drop.
      if (sendMode === "interrupt" && session.harnessSession && !session.opening) await this.interrupt(chatId);
      // Re-publish so the composer's "N waiting" chip appears now rather than at
      // this session's next status change of its own — same reason `schedule`
      // re-publishes for the steering chip.
      this.setStatus(session, session.status);
      return;
    }
    // Refused BEFORE the user row is written. A send that starts a turn on a
    // provider that cannot run it would otherwise land in the transcript as a
    // message nobody answered, sit in the outbox, and fail at turn start — and
    // the composer would already have cleared the draft. A send that steers a
    // LIVE turn is let through: the provider is evidently running it.
    if (!this.slots.isTurnLive(session)) await this.assertProviderAvailable(session);
    // A fast Send after selecting a persona must wait for the idle runtime to retire.
    if (session.personaChange) await session.personaChange.catch(() => {});
    // A model switch or Settings edit moved this chat's compact threshold.
    await this.refreshContextLimit(session);
    // Before the user row is written, not only in `buildOptions`: the row below
    // is stamped `effort: session.effort`, and on an unpinned chat's FIRST turn
    // of a session that was still `create()`'s placeholder — so the transcript
    // said `medium` while the session started at the app's `high`. Cheap: it
    // returns at once when every field is pinned.
    await this.posture.refreshInheritedPosture(session);
    const o: SendOptions = typeof opts === "string" ? { priority: opts } : opts;
    if (o.effort) this.applyEffort(session, o.effort);

    // A fresh user message supersedes any completed PR watch: the green "PR done"
    // dot resets so the chat reads as active again (the imminent turn flips it to
    // the pulsing running state). Persisted alongside the live flag so the reset
    // survives a reload too — otherwise a chat you'd already resumed past its
    // merge would go back to reading "PR done" the next time it rehydrated.
    session.prWatchSettled = false;
    const userMessageAt = this.now();
    session.writeChain = session.writeChain.catch(() => {}).then(async () => {
      try {
        await this.store.patchChat(chatId, { lastUserMessageAt: userMessageAt });
      } catch {
        /* best-effort: worst case the dot reads stale until the next write */
      }
    });

    // A message sent while a question is pending is an implicit decline: unblock
    // the AskUserQuestion(s) so this message can be consumed as the real reply.
    if (!o.keepPendingQuestions) {
      this.cards.declinePendingQuestions(
        session,
        "The user dismissed this question and replied with a message instead.",
      );
    }

    const steering = this.slots.isTurnLive(session);
    const id = this.genId();

    // Auto-surface the durable memories most relevant to THIS turn: a
    // <system-reminder> prepended to the SDK message, and a collapsed `context`
    // part on the transcript row so what was injected is auditable rather than
    // invisible. Once-per-session per memory, best-effort — a lookup failure
    // must never block the turn.
    //
    // Resolved BEFORE the row is emitted, because a row can't be patched after
    // the fact (transcripts are append-only). That costs the row a local memory
    // search's worth of latency; the alternative is a transcript that silently
    // omits context the model was given, which is the exact opacity this whole
    // parts mechanism exists to remove.
    const memory = await this.surfaceMemory(session, text);
    // Resolved BEFORE the row too, for the same reason: both ride to the model
    // invisibly, and the row is the only place the human can ever see them.
    const { images: pictures, files } = splitAttachments(o.images);
    const fileContext = files.length
      ? await this.media.describeAttachedFiles(chatId, files)
      : undefined;
    const peerContext = o.peer
      ? peerReminder(o.peer)
      : o.channel
        ? channelReminder(o.channel)
        : undefined;
    // A peer/channel turn keeps its text part even when empty (an image-only
    // send): the sender card is drawn per text part, and with none the row lost
    // its "from another chat" header the moment it gained a context part.
    const given = o.parts ?? (peerContext ? [{ kind: "text" as const, text }] : undefined);
    const parts = this.messageParts(text, given, memory, [
      ...(peerContext
        ? [{ label: o.peer ? "Sender attribution — another chat" : "Sender attribution — integration", text: peerContext }]
        : []),
      ...(fileContext ? [{ label: "Attachment paths", text: fileContext }] : []),
    ]);

    await this.emit(session, {
      kind: "user",
      id,
      chatId,
      ts: this.now(),
      turn: session.turn,
      sessionId: session.sessionId,
      text,
      images: o.images,
      effort: session.effort,
      steering: steering || undefined,
      // Only ever stamped for a turn the human did NOT type. Ordinary sends stay
      // unstamped: absence already means human on every row ever written, and
      // backfilling `"human"` would be a wide diff for no behaviour.
      ...(o.peer ? { origin: "peer" as const, peer: o.peer } : {}),
      ...(o.channel ? { origin: "channel" as const, channel: o.channel } : {}),
      ...(parts ? { parts } : {}),
      ...(o.clientId ? { clientId: o.clientId } : {}),
    });

    // A persona change can begin during memory, transcript, or image preparation.
    // Wait again at the last async boundary: queueing into a retiring input loses
    // the message even though its user row has already been persisted.
    while (session.personaChange) await session.personaChange.catch(() => {});
    this.resolveIdleAttention(session);
    session.outbox.push({
      id,
      text,
      images: pictures.length ? pictures : undefined,
      fileContext,
      memoryContext: memory?.block,
      peerContext,
      peer: o.peer,
      channel: o.channel,
      priority: o.priority ?? "next",
    });
    this.schedule(session);
    // AFTER schedule: the message is in the runtime's input by now, so a wait
    // that ends on this notification returns to a turn that already has the
    // message queued behind the tool result — never to one still waiting on it.
    if (steering) this.notifySteer(session);
  }

  /**
   * Wake every blocking wait this session has open. Listeners are snapshotted
   * first because a woken wait disposes its own registration synchronously.
   */
  private notifySteer(session: LiveSession): void {
    for (const listener of [...session.steerListeners]) {
      try {
        listener();
      } catch {
        /* a wait's listener must not break the send that woke it */
      }
    }
  }

  /**
   * Rank this project's durable memories against a turn's text and return an
   * invisible `<system-reminder>` block for the SDK message when relevant,
   * not-yet-surfaced ones clear the bar. Records only the memories given IN FULL
   * (`names`) so each body pushes at most once per session; the pointer-tier ones
   * (`pointed`) stay eligible, so a memory first seen as a one-liner can still
   * arrive whole on a later turn that matches it strongly. Best-effort: any
   * failure (or no memory service / no project) yields undefined and the turn
   * proceeds normally.
   */
  private async surfaceMemory(
    session: LiveSession,
    text: string,
  ): Promise<SurfacedMemory | undefined> {
    if (!this.memory || !session.projectId || !text.trim()) return undefined;
    try {
      // Resolved per turn, not per session: a budget raised mid-conversation
      // should apply to the next message, not to the next chat you open.
      const ctx = await this.agentContext?.(session.projectId);
      const surfaced = await this.memory.surfaceFor(session.projectId, text, {
        exclude: session.surfacedMemories,
        limit: ctx?.memory.surfaceLimit.effective,
        fullLimit: ctx?.memory.fullLimit.effective,
        charBudget: ctx?.memory.charBudget.effective,
      });
      if (!surfaced) return undefined;
      // Two tiers, recorded distinctly: `surfaced` got its full body into the
      // turn, `pointed` got only its name. Collapsing them would make a memory
      // that is merely ADJACENT to the work look as used as one that was read.
      for (const name of surfaced.names) {
        this.usage.recordUse(session, { category: "memory", identifier: name, detail: "surfaced" });
      }
      for (const name of surfaced.pointed) {
        this.usage.recordUse(session, { category: "memory", identifier: name, detail: "pointed" });
      }
      for (const name of surfaced.names) session.surfacedMemories.add(name);
      return surfaced;
    } catch {
      return undefined;
    }
  }

  /**
   * The authorship breakdown to persist on a user row, or undefined when there's
   * nothing to break down — a plain typed message with no injected context keeps
   * rendering exactly as it always has, and writes no extra bytes.
   *
   * Caller-supplied parts (a launched task's briefing) already satisfy
   * `composeMessageText(parts) === text`; the memory block is appended as a
   * `context` part, which composeMessageText would append to the text too. That
   * is deliberate: the block is NOT in `text` (it's prepended to the SDK message
   * separately, and only for the model), so it is marked `context` and the
   * renderer keeps it collapsed and out of the message body.
   */
  private messageParts(
    text: string,
    given: MessagePart[] | undefined,
    memory: SurfacedMemory | undefined,
    extra: { label: string; text: string }[] = [],
  ): MessagePart[] | undefined {
    if (!memory && !extra.length) return given;
    const parts: MessagePart[] = [
      ...(given ?? (text ? [{ kind: "text" as const, text }] : [])),
    ];
    // After the message, whatever order they reach the model in (attribution
    // and memory prefix it, the attachment note trails it — see `outboxText`):
    // the human's words lead the row, and the disclosures follow as one block.
    for (const e of extra) parts.push({ kind: "context", label: e.label, text: e.text });
    if (memory) {
      const count = memory.names.length + memory.pointed.length;
      const detail = memory.names.length ? `${memory.names.length} in full` : "names only";
      parts.push({
        kind: "context",
        label: `${count} project ${count === 1 ? "memory" : "memories"} surfaced — ${detail}`,
        text: memory.block,
      });
    }
    return parts;
  }

  /**
   * Hand the session's sent context to the init row that is about to be
   * written, at most once per `buildOptions` — see `pendingSentContext`.
   * The runtime's own init report fills in which tools each server exposed.
   */
  private takeSentContext(
    session: LiveSession,
    rowId: string,
    tools: unknown,
    mcpStatus: unknown,
  ): { sentContext?: SentContext } {
    const pending = session.pendingSentContext;
    if (!pending) return {};
    session.pendingSentContext = undefined;
    const mcpServers = withRuntimeMcpReport(pending.mcpServers, tools, mcpStatus);
    // Identical prompt to the last one this process wrote for the chat → point
    // at that row instead of writing 50KB again. The idle sweep stops and
    // resumes sessions all day, and every resume rebuilds the same prompt. Per
    // process, so a server restart writes it once more — the price of not
    // putting a hash on the chat record.
    // A digest, not the JSON itself: held per chat for the life of the process,
    // the raw key would keep ~50KB of prompt resident per chat ever resumed.
    const key = createHash("sha256")
      .update(JSON.stringify(pending.sections.map((s) => [s.id, s.label, s.text])))
      .digest("base64");
    const prior = this.lastSentContext.get(session.chatId);
    if (prior?.key === key) {
      return {
        sentContext: {
          ...pending,
          sameAs: prior.rowId,
          sections: pending.sections.map((s) => ({ ...s, text: "" })),
          mcpServers,
        },
      };
    }
    this.lastSentContext.set(session.chatId, { key, rowId });
    return { sentContext: { ...pending, mcpServers } };
  }

  /** Interrupt the running turn (streaming-input only), or end one that is still starting. False: nothing to stop. */
  async interrupt(chatId: string): Promise<boolean> {
    const session = this.sessions.get(chatId);
    if (!session?.turnOpen) return false;
    if (!session.harnessSession || session.opening) {
      return session.started && stopStart(session, {
        bus: this.bus, cards: this.cards, slots: this.slots, usage: this.usage, genId: this.genId, now: this.now,
        emit: (row) => this.emit(session, row), patchChat: (patch) => this.patchChat(chatId, patch),
        onTurnEnd: () => this.onTurnEnd(session, { stopped: true }), parkForPause: () => this.parkForPause(session),
      });
    }
    // A late Codex guard and the Composer's Stop button both end as
    // `subtype: "interrupted"`. Remember the user's intent before awaiting the
    // provider so a queued guard event cannot turn Stop into an automatic resume.
    session.explicitInterruptPending = true;
    try {
      await session.harnessSession.interrupt();
      // Interrupting abandons any tool blocked on a permission answer; clear the
      // pending prompts (+ their cards / attention items) so they don't strand.
      this.cards.drainPendingPermissions(session, "Interrupted.");
      this.bus.publish({ type: "notice", chatId, level: "info", text: "Interrupted." });
      return true;
    } catch (err) {
      // No terminal event follows a rejected interrupt. Let a separately-owned
      // guard interrupt recover normally if it still completes afterward.
      session.explicitInterruptPending = false;
      this.bus.publish({
        type: "error",
        chatId,
        message: "interrupt failed",
        detail: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /**
   * Switch the chat's mode; applies live via `setPermissionMode` if running.
   * `null` clears the chat's pin: the session drops to whatever the project /
   * app chain says right now and keeps tracking it from then on.
   */
  async setMode(chatId: string, modeId: string | null): Promise<PermissionMode> {
    const session = this.mustGet(chatId);
    // Both reads come before any change, so a mode that cannot be read throws with the chat as it was.
    const unpinned = { ...session, pins: { ...session.pins, modeId: undefined } };
    const target = modeId ?? (await this.posture.resolvePosture(unpinned)).modeId.effective;
    const resolved = await this.posture.resolveMode(target, session.projectId);
    if (modeId === null) delete session.pins.modeId;
    else session.pins.modeId = modeId;
    session.modeId = target;
    // Re-stamp the tool gate, not just the permission mode. Without this a
    // chat switched INTO a restricted mode kept running under the previous
    // mode's (absent) denylist until its next session build, and a chat
    // switched OUT of one stayed restricted — in both directions the guard
    // was enforcing a mode the chat was no longer in.
    const policyBefore = toolPolicyKey(session);
    this.posture.stampModeGate(session, resolved);
    // The guard is now right, but the RUNTIME's tool catalogue is not: those
    // lists are fixed when the session is created, and `setPermissionMode`
    // does not revisit them. So a chat switched out of a restrictive mode
    // would keep its tools hidden, and one switched in would keep seeing tools
    // the guard will now refuse — the catalogue disagreeing with the rule.
    // Retire the runtime and resume its transcript, the same move
    // `setPersona` makes for the same reason (instructions are fixed at
    // startup too). Only when the policy actually MOVED: most mode switches
    // change nothing here and must not cost a restart.
    //
    // NEVER MID-TURN, though — and not merely as a courtesy. `chat_set_mode`
    // is a tool the agent can call on its OWN chat, from inside its own turn:
    // `stop()` waits for that run loop, the run loop is waiting for this tool
    // handler to return, and the call hangs until the stop timeout fires and
    // aborts the turn it was serving. A human switching mode on a running
    // chat would lose the turn the same way, just without the deadlock.
    //
    // Deferring is safe because the two halves have different jobs. The GUARD
    // is the enforcement and it is already updated above, synchronously, so
    // the very next call is judged by the new policy. The CATALOGUE is only
    // what the model can see, and a stale one costs a refusal it could have
    // been spared — never a tool it should not have had. But it must actually
    // HAPPEN: left to "the next session build" the runtime can outlive many
    // more turns, and a chat switched OUT of a restrictive mode would keep its
    // newly allowed tools unregistered until some unrelated reap. So the debt
    // is recorded and settled by `drainPendingPolicyRestart` at turn end.
    if (session.started && toolPolicyKey(session) !== policyBefore) {
      if (!session.turnOpen && !ACTIVE_STATUSES.has(session.status)) {
        session.switching = true;
        await this.stop(chatId);
      } else {
        session.pendingPolicyRestart = true;
      }
    }
    const mode = resolved?.permissionMode ?? BUILTIN_MODE_PERMISSION[target] ?? "default";
    if (session.harnessSession) {
      // The freshly stamped gate travels with the mode. An adapter whose only
      // interception point is its own permission prompt (ACP) has to know the
      // policy moved, because the deferred restart above may be a whole turn
      // away and the spec's copy was frozen at construction.
      const policy = { allowedTools: session.allowedTools, disallowedTools: session.deniedTools };
      await session.harnessSession.setPermissionMode(mode, policy).catch((err) => {
        this.bus.publish({
          type: "error",
          chatId,
          message: "setMode failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      });
    }
    // `undefined` is how the store drops a key — `patchChat` spreads the patch
    // over the row and JSON serialisation omits it — so this really unpins.
    void this.patchChat(chatId, { modeId: modeId ?? undefined });
    return mode;
  }

  /**
   * Set reasoning effort; applies live via the flag-settings layer if running.
   * `null` clears the pin, as in {@link setMode}.
   */
  async setEffort(chatId: string, effort: Effort | null): Promise<void> {
    const session = this.mustGet(chatId);
    let next: Effort;
    if (effort === null) {
      delete session.pins.effort;
      next = (await this.posture.resolvePosture(session)).effort.effective;
    } else {
      session.pins.effort = effort;
      next = effort;
    }
    this.applyEffort(session, next);
    void this.patchChat(chatId, { effort: effort ?? undefined });
  }

  async setPersona(chatId: string, personaId: string | null): Promise<void> {
    const session = this.mustGet(chatId);
    if (session.personaChange) throw new PersonaRefused("A persona change is already in progress.");
    const assertIdle = () => {
      if (session.turnOpen || ["running", "queued", "waiting", "awaiting-input"].includes(session.status)) {
        throw new PersonaRefused("Wait for the current turn to finish before changing persona.");
      }
    };
    assertIdle();
    const change = (async () => {
      if (personaId) {
        if (!this.authored) throw new Error("Persona configuration is unavailable.");
        const project = await this.projectForChat(chatId);
        const paths = project ? configPathsFor(project, this.store.projectConfigDir(project.id)) : null;
        await resolvePersona(this.authored, personaId, paths?.configDir);
      }
      // A message may have started while the definition was being read.
      assertIdle();
      // Instructions are fixed at provider startup. Retire the idle runtime and
      // resume its transcript so selection changes reach both providers.
      if (session.started) {
        session.switching = true;
        await this.stop(chatId);
      }
      const saved = await this.store.patchChat(chatId, { personaId: personaId ?? undefined });
      if (!saved) throw new PersonaRefused("Chat no longer exists.");
      session.personaId = saved.personaId;
      this.bus.publish({ type: "chat-update", chat: saved });
    })();
    session.personaChange = change;
    try { await change; }
    finally { session.personaChange = undefined; }
  }

  /** Switch the active agent (applies to the next turn / restart). */
  async setAgent(chatId: string, agentId: string | null): Promise<void> {
    const session = this.mustGet(chatId);
    session.agentId = agentId ?? undefined;
    void this.patchChat(chatId, { agentId: agentId ?? undefined });
  }

  /**
   * Switch the model backing the chat. Applies live via the session's
   * `setModel` when one is running, pins new/resumed sessions, and persists
   * `chat.model` (emitting `chat-update`). `null` or an empty string clears the
   * PIN — the session then runs whatever model the project / app chain names,
   * or the runtime's own default when neither does.
   */
  async setModel(chatId: string, model: string | null): Promise<void> {
    const session = this.mustGet(chatId);
    const pin = model?.trim() || undefined;
    let next: string | undefined;
    if (pin === undefined) {
      delete session.pins.model;
      next = (await this.posture.resolvePosture(session)).model.effective;
    } else {
      session.pins.model = pin;
      next = pin;
    }
    session.modelOverride = next;
    session.model = next; // reflect the choice on subsequent transcript rows
    if (session.harnessSession && next) {
      await session.harnessSession.setModel(next).catch((err) => {
        this.bus.publish({
          type: "error",
          chatId,
          message: "setModel failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      });
      // A PROVIDER THAT CANNOT SWITCH LIVE HAS ONLY RECORDED THE CHOICE.
      //
      // goose resolves its model from `GOOSE_MODEL` when the process spawns and
      // has no way to change it afterwards, so `AcpSession.setModel` just stores
      // it — while `chat.model` was already persisted and the picker already
      // shows the new name. Measured on the wire: pick a different model
      // mid-chat and EVERY subsequent request still goes out as the old one,
      // with the UI naming the new one. A model picker that silently does not
      // change the model is worse than one that refuses.
      //
      // So retire the native session the way `/clear` does and let the next
      // message spawn a fresh one — that one reads the new model. Dispatch's
      // transcript is the durable record either way, and the handoff is the
      // path the provider already supports.
      if (!this.harnesses?.find(session.harnessKind)?.capabilities.liveModelSwitch) {
        this.retireNativeSession(session, `switching to ${next}`);
      }
    }
    void this.patchChat(chatId, { model: pin });
  }

  /**
   * Move a Dispatch chat to another runtime. Native session ids cannot cross
   * providers, so the new provider starts a fresh native session and receives a
   * bounded, provider-neutral transcript handoff on its first turn.
   */
  async setHarness(chatId: string, harness: HarnessKind, subscriptionId?: string): Promise<void> {
    const chat = await this.store.getChat(chatId);
    if (!chat) throw new Error(`chat "${chatId}" not found`);
    // Refused for a provider nothing registered. The switch stops the live
    // session and drops the native session id, so moving a chat onto a
    // provider that cannot run it would strand it on that provider with its
    // old session already gone. A registered-but-not-installed provider is
    // allowed: the chat then shows that state, and installing the CLI fixes it.
    if (this.harnesses && !this.harnesses.find(harness)) {
      // Same post-listen activation window as `resolveHarness`.
      await this.plugins?.activationSettled?.();
      if (!this.harnesses.find(harness)) {
        throw new ProviderUnavailableError(providerAvailability(harness, [])!);
      }
    }
    const previous = chat.harness;
    if (previous === harness) {
      if (subscriptionId) await this.setSubscription(chatId, subscriptionId);
      return;
    }

    const existing = this.sessions.get(chatId);
    if (existing) {
      existing.switching = true;
      await this.stop(chatId);
      this.sessions.delete(chatId);
    }

    const settings = await this.store.settingsOrNull();
    const efforts =
      this.harnesses?.find(harness)?.capabilities.efforts ?? providerFor(harness).efforts;
    const updated: Chat = {
      ...chat,
      harness,
      // No handoff from a chat that named no provider: there is no runtime to
      // hand off FROM, and `from` is a provider id.
      harnessHandoff: previous ? { from: previous, to: harness, at: this.now() } : undefined,
      // Pinned on the new provider exactly as a new chat is: the named account
      // when it belongs to that provider, else that provider's default. The old
      // pin cannot carry over — it names the previous provider's login.
      subscriptionId: pinnedIdOf(subscriptionFor(settings, harness, subscriptionId)),
      sessionId: undefined,
      agentId: (this.harnesses?.find(harness)?.capabilities.subagents ??
        providerFor(harness).subagents)
        ? chat.agentId
        : undefined,
      // A model pin names the OLD provider's catalogue, so it is dropped — the
      // chat then inherits the new provider's project/app default live. An
      // effort pin is provider-neutral and survives, unless the new provider
      // has no such level, in which case it is dropped for the same reason
      // rather than clamped into a pin the human never chose.
      model: undefined,
      effort: chat.effort && efforts.includes(chat.effort) ? chat.effort : undefined,
      status: "idle",
      updatedAt: this.now(),
    };
    const saved = await this.store.saveChat(updated);
    const project = await this.store.projectOrNull(saved.projectId);
    this.create(saved, project, saved.worktrees[0]);
    this.bus.publish({ type: "chat-update", chat: saved });
    this.bus.publish({
      type: "notice",
      chatId,
      level: "info",
      text: previous
        ? `Switched from ${previous} to ${harness}. The next turn will receive a transcript handoff.`
        : `Switched to ${harness}.`,
    });
  }

  /**
   * Move a chat to another login account.
   *
   * Another provider's account is a provider move, so it goes through
   * `setHarness` and its transcript handoff. Another account of the SAME
   * provider keeps the conversation native when it can: the session is stopped,
   * the provider copies its session file into the target account's config dir,
   * and the next turn resumes it there — full context, no summary. When the
   * copy can't be made (no session yet on disk, a provider that can't transfer,
   * an I/O failure) it degrades to the same handoff a provider move uses, so a
   * switch never leaves a chat unable to continue.
   */
  async setSubscription(chatId: string, subscriptionId: string): Promise<void> {
    const chat = await this.store.getChat(chatId);
    if (!chat) throw new Error(`chat "${chatId}" not found`);
    const settings = await this.store.settingsOrNull();
    const target = findSubscription(settings, subscriptionId);
    if (!target) throw new Error(`subscription "${subscriptionId}" not found`);
    const provider = chat.harness;
    if (!provider || target.provider !== provider) {
      await this.setHarness(chatId, target.provider, target.id);
      return;
    }
    const current = chatSubscription(settings, {
      harness: provider,
      subscriptionId: chat.subscriptionId,
    });
    if (current.id === target.id) {
      // Nothing to move, but make an implicit resolution explicit so a later
      // change of default can't re-home this chat underneath its session.
      if (!target.implicit && chat.subscriptionId !== target.id) {
        const saved = await this.store.saveChat({ ...chat, subscriptionId: target.id });
        const live = this.sessions.get(chatId);
        if (live) live.subscriptionId = target.id;
        this.bus.publish({ type: "chat-update", chat: saved });
      }
      return;
    }

    const existing = this.sessions.get(chatId);
    if (existing) {
      existing.switching = true;
      await this.stop(chatId);
      this.sessions.delete(chatId);
      if (!existing.sessionId) chat.sessionId = undefined; // The stop carried out a "Clear context" still waiting.
    }

    const from = accountOf(current);
    const to = accountOf(target);
    const harness = this.harnesses?.find(provider);
    const carried =
      Boolean(chat.sessionId) &&
      (await (harness?.transferSession?.(chat.sessionId!, from, to) ?? Promise.resolve(false)).catch(
        log.fallback(false, "session not carried to the other account", { chatId }),
      ));

    const updated: Chat = carried
      ? { ...chat, subscriptionId: pinnedIdOf(target), status: "idle", updatedAt: this.now() }
      : {
          ...chat,
          subscriptionId: pinnedIdOf(target),
          // A session that exists only in the old account's dir is unresumable
          // from the new one — resuming it would fail on the first turn.
          sessionId: undefined,
          ...(chat.sessionId
            ? {
                harnessHandoff: {
                  from: provider,
                  to: provider,
                  at: this.now(),
                  fromSubscription: current.id,
                  toSubscription: target.id,
                },
              }
            : {}),
          status: "idle",
          updatedAt: this.now(),
        };
    const saved = await this.store.saveChat(updated);
    const project = await this.store.projectOrNull(saved.projectId);
    // `resume`, not `create`, when the session came across: `create` arms no
    // resume id, so the next turn would open a FRESH session on the new account
    // and the copied transcript would sit there unread — caught on a live run,
    // where the chat answered "this appears to be the start of our conversation".
    if (carried) this.resume(saved, project, saved.worktrees[0]);
    else this.create(saved, project, saved.worktrees[0]);
    this.bus.publish({ type: "chat-update", chat: saved });
    this.bus.publish({
      type: "notice",
      chatId,
      level: "info",
      text: carried
        ? `Switched to ${target.name}. The conversation continues on that account with its full context.`
        : chat.sessionId
          ? `Switched to ${target.name}. The session couldn't be carried across, so the next turn receives a transcript handoff.`
          : `Switched to ${target.name}.`,
    });
  }

  /** The chat's live context-window breakdown, or null when nothing is live. See {@link ContextMeter.usage}. */
  getContextUsage(chatId: string): Promise<ContextUsage | null> {
    return this.meter.usage(this.sessions.get(chatId));
  }

  /**
   * Compact the session's context in place via the SDK's native `/compact`
   * command (summarize-and-continue, keeping the session id). Runs as a turn on
   * the existing subprocess; a notice marks it in the transcript. No-op guard is
   * unnecessary — an empty context compacts to nothing harmlessly.
   */
  async compact(chatId: string, focus?: string): Promise<void> {
    const session = this.mustGet(chatId);
    // An explicit focus wins; otherwise the app-wide standing one, so the meter
    // button and an agent's bare `compact_context` both honour it.
    const resolved = normalizeCompactFocus(focus) ?? (await this.defaultCompactFocus());
    await this.emit(session, {
      kind: "notice",
      id: this.genId(),
      chatId,
      ts: this.now(),
      sessionId: session.sessionId,
      level: "info",
      // One transcript line; the focus itself keeps its shape on the way to the
      // adapter.
      text: resolved ? `Compacting context — keep: ${oneLineFocus(resolved)}` : "Compacting context…",
    });
    // A runtime whose compaction is a turn gets it queued like one: behind the
    // running turn, opening its own, and STARTING the session if it is not
    // live — handed to the adapter on the side, it was dropped by a session
    // that had not started and never showed the chat as busy.
    if (session.harnessSession && !this.controlTurns(session)) {
      void session.harnessSession.compact(resolved);
      return;
    }
    session.outbox.push({
      id: this.genId(),
      text: compactCommand(resolved),
      control: true,
      command: { kind: "compact", focus: resolved },
      priority: "next",
    });
    this.schedule(session);
  }

  /** The standing compaction focus from settings, or undefined when none is set. */
  private async defaultCompactFocus(): Promise<string | undefined> {
    const settings = await this.store.settingsOrNull();
    return normalizeCompactFocus(settings?.autoCompact?.instructions);
  }

  /**
   * The token count past which THIS session's context should be compacted at
   * turn end, or undefined for "the model's own maximum". Per-model entries
   * beat the global per-chat limit; the per-model key is matched the way the
   * picker matches ids, so "opus[1m]" set in Settings still fires for a chat
   * whose runtime reported "claude-opus-4-8[1m]".
   */
  private compactThreshold(
    session: LiveSession,
    settings: AppSettings | null,
  ): number | undefined {
    if ((settings?.autoCompact?.enabled ?? true) === false) return undefined;
    const perModel = settings?.autoCompact?.perModel ?? {};
    for (const id of [session.modelOverride, session.model]) {
      if (!id) continue;
      const hit = perModelThreshold(perModel, id);
      if (hit) return hit;
    }
    return settings?.harness?.contextLimits?.perChatTokens;
  }

  /**
   * Make the session about to take a message enforce the chat's CURRENT
   * threshold. Every runtime Dispatch ships fixes it at spawn — Claude accepts
   * `applyFlagSettings({ autoCompactWindow })` and changes nothing (measured:
   * a chat switched from a 100k-limit model to a 150k one kept compacting at
   * 100k), and Codex's `thread/settings/update` has no such field — so after a
   * model switch or a Settings edit the old limit kept firing. A provider that
   * implements `setContextTokenLimit` takes it live; otherwise the idle runtime
   * is retired and the message resumes it with the new one (context intact —
   * the same retire-and-resume the persona switch and idle sweep do).
   */
  private async refreshContextLimit(session: LiveSession): Promise<void> {
    if (!session.started || session.turnOpen) return;
    if (!session.harnessSession) return;
    if (!RETIRABLE_STATUS.has(session.status) || session.outbox.length > 0) return;
    const settings = await this.store.settingsOrNull();
    const limit = this.compactThreshold(session, settings);
    // The window hint moves the trigger as surely as the limit does — but only
    // on a runtime that reads it, and the one sign of that is a session that
    // takes both live. Codex declares `nativeContextLimit` and ignores the
    // hint, so counting it there retired an idle Codex chat over a Claude-only
    // setting it never reads.
    const windowHint = settings?.autoCompact?.window;
    const live = session.harnessSession;
    const hintMoved = Boolean(live?.setContextTokenLimit) && windowHint !== session.compactWindowHint;
    if (limit === session.compactLimit && !hintMoved) {
      session.compactWindowHint = windowHint;
      return;
    }
    // A runtime that never reads the limit is held to it by the turn-end
    // check alone, which reads Settings live: just move the host's number.
    const caps = this.harnesses?.find(session.harnessKind)?.capabilities;
    if (!caps?.nativeContextLimit) {
      session.compactLimit = limit;
      session.compactWindowHint = windowHint;
      return;
    }
    if (live?.setContextTokenLimit) {
      try {
        // The adapter accepts a move its runtime would not notice (Claude:
        // two limits that clamp to one window) and refuses one it would.
        await live.setContextTokenLimit(limit, windowHint);
        session.compactLimit = limit;
        session.compactWindowHint = windowHint;
        return;
      } catch {
        /* fall through to the respawn */
      }
    }
    // Re-checked after the awaits: a message may have started the turn meanwhile.
    if (session.turnOpen || !RETIRABLE_STATUS.has(session.status)) return;
    // Quiet, like the idle sweep: a retired runtime is not a finished task.
    session.switching = true;
    await this.stop(session.chatId);
  }

  /**
   * Auto-compact when the last turn left the context past its threshold. The
   * broker's own trigger, applied identically to every provider — Claude also
   * has the SDK's native window-based trigger and Codex its
   * `model_auto_compact_token_limit`; this is the one that reads Settings.
   */
  private async compactIfPastThreshold(session: LiveSession, ok: boolean): Promise<void> {
    // A compaction is a turn like any other; a pause holds it too.
    if (!ok || this.slots.pauseFor(session)) return;
    const settings = await this.store.settingsOrNull();
    const limit = this.compactThreshold(session, settings);
    if (!limit || (session.lastContextTokens ?? 0) < limit) return;
    // Already tried at this exact reading — see `autoCompactedAt`.
    if (session.autoCompactedAt === session.lastContextTokens) return;
    session.autoCompactedAt = session.lastContextTokens;
    const focus = normalizeCompactFocus(settings?.autoCompact?.instructions);
    if (session.harnessSession && !this.controlTurns(session)) {
      void session.harnessSession.compact(focus);
      return;
    }
    // Flushed now rather than scheduled: the caller is the turn end, which next
    // sees the runtime holding input and keeps the chat running for it.
    session.outbox.push({
      id: this.genId(),
      text: compactCommand(focus),
      control: true,
      command: { kind: "compact", focus },
      priority: "next",
    });
    this.flushOutbox(session);
  }

  /**
   * Record that a `watch_pr` on this chat reached a terminal PR state. Sets the
   * sticky display flag so the chat's dot turns green ("PR done") the moment the
   * agent settles back to idle; a new user message (or fork/clear) clears it.
   */
  markPrWatched(chatId: string, pr?: { number: number; state: "merged" | "closed" }): void {
    const session = this.sessions.get(chatId);
    if (session) session.prWatchSettled = true;
    // The in-memory flag above only lives as long as the session does — it used
    // to be the ONLY record, so a server restart (or just a page reload, which
    // rehydrates from the store) dropped a landed chat back to a neutral gray
    // dot. Stamp the PR ref too, so `isPrSettledIdle` can rebuild the state.
    if (pr) void this.persistPrSettled(chatId, pr);
  }

  /** Record a terminal PR state + when we saw it on the chat's matching ref. */
  private async persistPrSettled(
    chatId: string,
    pr: { number: number; state: "merged" | "closed" },
  ): Promise<void> {
    try {
      const chat = await this.store.getChat(chatId);
      if (!chat?.prs?.some((p) => p.number === pr.number)) return;
      const prs = chat.prs.map((p) =>
        p.number === pr.number
          ? // FIRST observation wins. Re-stamping on a later look (a second
            // watch_pr over an already-merged PR) would push `settledAt` past
            // user messages that came after the real merge, and the dot would
            // wrongly go green again on the next reload.
            { ...p, state: pr.state, settledAt: p.settledAt ?? this.now() }
          : p,
      );
      // patchChat, not saveChat: settling a PR is bookkeeping, not conversational
      // activity, so it must not bump the chat up the sidebar's recency sort.
      const saved = await this.store.patchChat(chatId, { prs });
      if (saved) this.bus.publish({ type: "chat-update", chat: saved });
    } catch {
      /* best-effort: the live flag still carries the dot for this session */
    }
  }

  /**
   * Settle a `failed`/`error` chat back to `idle` without a new turn.
   *
   * Those two statuses are otherwise only overwritten by the next message, so a
   * chat whose last turn died stayed in the sidebar's "needs input" queue until
   * someone talked to it or deleted it. Nothing else is touched: `onTurnFailed`
   * keeps the runtime session alive, and `onError` has already torn it down —
   * either way the next message does exactly what it would have done.
   *
   * A no-op on any other status, so a stale button click can't yank a chat
   * that has since started running back to idle.
   */
  clearError(chatId: string): void {
    const session = this.mustGet(chatId);
    if (session.status !== "failed" && session.status !== "error") return;
    this.setStatus(session, "idle", { state: "idle" });
  }

  /**
   * Clear the model's context via the SDK's native `/clear` command — starts the
   * next turn fresh. The persisted transcript (messages.jsonl) is intentionally
   * left intact; only the model's working context is reset. A notice records it.
   */
  clearContext(chatId: string): void {
    const session = this.mustGet(chatId);
    void this.emit(session, {
      kind: "notice",
      id: this.genId(),
      chatId,
      ts: this.now(),
      sessionId: session.sessionId,
      level: "info",
      text: "Cleared the model's context (transcript kept).",
    });
    if (session.harnessSession && !this.controlTurns(session)) {
      // Codex has native compaction but no in-thread `/clear`: retire the native
      // thread and let the next user message create a fresh one. Dispatch's
      // transcript remains the durable conversation record.
      this.retireNativeSession(session);
      return;
    }
    // In-band where the runtime has it: the CLI keeps its process and every
    // MCP server it holds, where a retire-and-respawn would rebuild them all.
    session.outbox.push({
      id: this.genId(),
      text: "/clear",
      control: true,
      command: { kind: "clear" },
      priority: "next",
    });
    this.schedule(session);
  }

  /**
   * Retire the NATIVE session, keeping the Dispatch chat.
   *
   * The next user message spawns a fresh one, which is the only way a change
   * the provider cannot apply in place (a model on ACP) actually takes effect.
   * Dispatch's transcript is the durable conversation record, so nothing the
   * user can see is lost; what goes is the provider-side thread and the cost
   * baseline that belonged to it — measuring a fresh thread's `total_cost_usd`
   * against a dead one's total would understate its first turn.
   *
   * `clearContext` calls this too, so there is ONE implementation of "retire
   * the thread" rather than two copies that can drift.
   */
  private retireNativeSession(session: LiveSession, why?: string): void {
    const live = session.harnessSession;
    if (!live) return;
    // DELIBERATELY NOT `switching = true`. That flag exists for `onDone` to
    // consume — it is what makes a stop during a harness/account switch settle
    // quietly instead of publishing a `done` attention item and a push. This
    // path never reaches `onDone`: the consumer only calls it while
    // `session.harnessSession === live` (see the stream loop), and the line
    // below clears that first. So the flag would never be read, would sit
    // `true` on a session object that outlives the turn, and would silently
    // swallow the NEXT genuine session-end notification for that chat.
    session.harnessSession = undefined;
    session.started = false;
    session.sessionId = undefined;
    this.usage.resetBaseline(session);
    session.managerGrant?.revoke();
    session.managerGrant = undefined;
    void live.dispose();
    // The retired runtime's in-flight manager waits go with it, as on `stop`.
    session.abortController?.abort();
    void this.patchChat(session.chatId, {
      sessionId: undefined,
      costBaselineUsd: undefined,
      tokenBaseline: undefined,
    });
    // Said out loud, because a silently restarted session looks like a chat
    // that forgot what it was doing. `clearContext` emits its own notice before
    // calling here, so it passes no reason and gets no second one.
    if (why) {
      void this.emit(session, {
        kind: "notice",
        id: this.genId(),
        chatId: session.chatId,
        ts: this.now(),
        level: "info",
        text: `Restarted the agent (${why}) — this provider cannot change it on a live session.`,
      });
    }
    this.onTurnEnd(session);
  }

  /** Stop the live subprocess (tree-kill via abort) but keep the chat record. */
  async stop(chatId: string): Promise<void> {
    const session = this.sessions.get(chatId);
    if (!session) return;
    log.debug("session stop requested", { chatId, status: session.status });
    // RE-ARM RESUME, ahead of the terminal early-return because a session that
    // already ended needs it just as much.
    //
    // Without this a stopped chat silently forgets. `stop()` KEEPS the entry in
    // `sessions` — that is the whole difference from `drop()` — so
    // `ensureSession`'s `if (!broker.has(chatId))` never fires and never
    // re-seeds `resumeSessionId` from `chat.sessionId`, and `startTurn` already
    // consumed whatever was there. The next message then builds options with no
    // `resume` and starts a FRESH SDK session: the transcript survives, the
    // model's context does not.
    //
    // It only became load-bearing when stopping stopped being rare — a reap
    // button and an idle sweep both land here. `fork()` does the same thing one
    // screen down, for the same reason.
    session.resumeSessionId = session.sessionId;
    session.startToken = undefined;
    dropOutbox(session, { usage: this.usage, patchChat: (patch) => this.patchChat(chatId, patch) });
    // Already terminal — nothing to tear down. Never re-run onDone (that would
    // emit a duplicate "Session ended" attention item, e.g. from dispose()).
    if ((session.status === "done" || session.status === "error") && !session.started) {
      this.dequeue(chatId);
      return;
    }
    this.cards.drainPendingPermissions(session, "Session stopped.");
    // Close the timeline HERE rather than leaving it to crash recovery: a
    // stopped session's spans have a known end, and an open row would otherwise
    // be truncated back to the last heartbeat by the next boot.
    session.activity.dispose(this.now());
    this.dequeue(chatId);

    if (session.started && session.harnessSession) {
      const live = session.harnessSession;
      session.stopping = true;
      const teardown = Promise.allSettled([
        live.dispose(),
        session.runLoop ?? Promise.resolve(),
      ]).then(() => undefined);
      // After dispose has begun, so the adapter reads it as the stop it is and
      // not as its runtime dying. This is the signal Dispatch's own tools hang
      // off: without it a `wait` or `wait_for_chat` the agent was blocked in
      // outlived the session that called it.
      session.abortController?.abort();
      // The ONE grace window bounds disposal itself as well as the iterator it
      // should close. A provider that stops answering during dispose cannot hold
      // this route (and a fresh manager grant) forever.
      await this.awaitLoop(teardown, this.stopTimeoutMs);
      // A provider can acknowledge dispose without closing its event iterator.
      // Retire this exact runtime anyway so the next message mints fresh manager
      // credentials instead of reusing a session whose grant was just revoked.
      if (session.harnessSession === live) this.onDone(session);
      session.managerGrant?.revoke();
      session.managerGrant = undefined;
    } else {
      this.onDone(session);
    }
  }

  /**
   * Fork the SDK session at a past message uuid (rollback). Ends the current
   * live query if any and arms a forked start for the next `sendMessage`.
   */
  async fork(chatId: string, atMessageUuid: string): Promise<SessionView | null> {
    const session = this.sessions.get(chatId);
    if (!session) return null;
    // Abandon any in-flight permission prompt (+ its card / attention item); the
    // forked turn starts fresh, so a stranded "allow?" would never resolve.
    this.cards.drainPendingPermissions(session, "Session forked.");
    session.startToken = undefined;
    session.activity.dispose(this.now());
    if (session.started && session.harnessSession) {
      const live = session.harnessSession;
      session.stopping = true;
      const teardown = Promise.allSettled([
        live.dispose(),
        session.runLoop ?? Promise.resolve(),
      ]).then(() => undefined);
      // Same as `stop`: the manager tools' waits hang off this signal.
      session.abortController?.abort();
      await this.awaitLoop(teardown, this.stopTimeoutMs);
      session.managerGrant?.revoke();
      session.managerGrant = undefined;
    }
    // A timed-out provider is detached below, so its consumer can no longer
    // reach onDone(). Clear the teardown marker here before the replacement
    // provider starts; otherwise its real error is misread as this old abort.
    session.stopping = false;
    session.started = false;
    session.harnessSession = undefined;
    session.toolTurn.clear();
    session.guardRecoveries.length = 0;
    session.explicitInterruptPending = false;
    session.turnOpen = false;
    session.resumeSessionId = session.sessionId;
    session.forkAtUuid = atMessageUuid;
    session.fork = true;
    this.setStatus(session, "idle", { state: "idle" });
    this.pump(); // A start called off above never reaches `onDone`, which is what gives its slot away.
    return this.view(session);
  }

  /**
   * Forget a session entirely (the chat was DELETED). Unlike `stop()` — which
   * tears the subprocess down but keeps the entry so a worktree rebind / resume
   * can reuse it — `drop()` removes it from the map so a create→delete cycle
   * can't leak `LiveSession` objects. Call AFTER `stop()` has settled.
   */
  drop(chatId: string): boolean {
    this.sessions.get(chatId)?.activity.dispose(this.now());
    this.dequeue(chatId);
    // Tear down the chat's persistent shells alongside its session — a deleted
    // chat must not leak live powershell processes.
    void this.terminals?.killChat(chatId).catch(log.swallow("shell kill for a deleted chat failed", { chatId }));
    this.lastSentContext.delete(chatId);
    return this.sessions.delete(chatId);
  }

  /**
   * The chat's forwarded terminal ports, shaped for a tool result — or nothing
   * at all, so a result on an install with no backend is byte-identical.
   */
  private forwardedPorts(chatId: string): {
    ports?: { remotePort: number; url: string; remoteUrl?: string; label?: string; backend: string }[];
  } {
    if (!this.terminalBackends?.size) return {};
    const ports = this.terminalBackends.ports(chatId);
    return ports.length
      ? {
          ports: ports.map(({ remotePort, url, remoteUrl, label, backend }) => ({
            remotePort,
            url,
            ...(remoteUrl ? { remoteUrl } : {}),
            backend,
            ...(label ? { label } : {}),
          })),
        }
      : {};
  }

  /* ------------------------------------------------------ introspection */

  has(chatId: string): boolean {
    return this.sessions.has(chatId);
  }

  getStatus(chatId: string): ChatStatus | undefined {
    return this.sessions.get(chatId)?.status;
  }

  /**
   * Whether this chat has work that is going to open a turn, even though its
   * status does not say so yet.
   *
   * `getStatus` alone is not enough to conclude a chat has stopped, because
   * `onTurnEnd` publishes `idle` BEFORE flushing what was queued during the
   * turn. Anyone acting on "it is at rest" — the completion notice is the first
   * — has to ask this too, or it acts in the gap.
   *
   * False for a chat with no live session: nothing is queued anywhere, and that
   * is the most stopped a chat gets.
   */
  hasPendingWork(chatId: string): boolean {
    const session = this.sessions.get(chatId);
    if (!session) return false;
    return (
      (session.flushingSends ?? 0) > 0 ||
      session.pendingSends.length > 0 ||
      this.queuedCount(session) > 0
    );
  }

  /**
   * Root pid of every live session that has one, as `chatId → pid`.
   *
   * The whole point is that a chat's cost is its process TREE, not this one
   * process: the MCP servers hanging off it are most of the weight. Callers walk
   * down from here (see `ChatProcessService`). A chat whose harness can't name a
   * per-session process is simply absent rather than reported as zero — see
   * {@link HarnessSession.pid}.
   */
  sessionPids(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [chatId, session] of this.sessions) {
      const pid = session.harnessSession?.pid?.();
      if (typeof pid === "number") out.set(chatId, pid);
    }
    return out;
  }

  getSession(chatId: string): SessionView | undefined {
    const s = this.sessions.get(chatId);
    return s ? this.view(s) : undefined;
  }

  list(): SessionView[] {
    return [...this.sessions.values()].map((s) => this.view(s));
  }

  /**
   * Every session whose turn is still in flight, with the messages it never got
   * to deliver — the raw material for auto-resume after a deliberate restart.
   *
   * Taken BEFORE `dispose()` runs because both halves of it are destroyed by the
   * teardown itself: `stop()` overwrites `status` with `done` and clears
   * `outbox` unconditionally (that clear is why a message you sent seconds
   * before an update simply vanished). Read afterwards, this returns nothing
   * interesting and the whole feature is silently a no-op — hence the standalone
   * method rather than deriving it from {@link list} at the call site.
   *
   * `queued` counts: it never started a turn, so its outbox is the entire thing
   * the human is waiting on. `idle`/`done`/`failed`/`error` deliberately do not —
   * those chats were not doing anything to continue.
   */
  interruptionSnapshot(): InterruptionSnapshot[] {
    const out: InterruptionSnapshot[] = [];
    for (const session of this.sessions.values()) {
      if (!this.slots.isTurnLive(session) && session.status !== "queued") continue;
      // Parked by the pause with nothing of the human's held. The persisted
      // pause briefs it on resume; a restart ticket too would hand it a second
      // "carry on" in the same turn.
      if (
        session.status === "queued" &&
        session.outbox.length === 0 &&
        this.slots.interruptedByPause(session)
      ) {
        continue;
      }
      out.push({
        chatId: session.chatId,
        status: session.status,
        pending: session.outbox
          // `control` items are the broker's own `/compact` and `/clear`.
          // Replaying one is never right, and replaying `/clear` actively
          // destroys what the resume restored. Filtered HERE because only the
          // broker knows which outbox entries it authored.
          .filter((item) => !item.control && item.text.trim().length > 0)
          // Text and sender only. Images live as asset refs on rows already in
          // the transcript, and re-resolving them at boot would mean re-inlining
          // base64 from disk for a message the model may not even need.
          .map((item) => ({
            text: item.text,
            ...(item.peer ? { peer: item.peer } : {}),
            ...(item.channel ? { channel: item.channel } : {}),
          })),
      });
    }
    return out;
  }

  /**
   * Apply the app-level cap (`AppSettings.maxActiveSessions`). `undefined` — a
   * cleared field — falls back to the boot value, so `DISPATCH_MAX_ACTIVE_SESSIONS`
   * keeps meaning exactly what it did for installs that set it.
   *
   * Raising it drains the queue immediately rather than waiting for the next
   * turn to settle: the reason you raise the cap is that chats are parked RIGHT
   * NOW, and a control whose effect only shows up after some unrelated chat
   * finishes reads as broken.
   *
   * Lowering it never preempts. A running turn has a subprocess, injected
   * context and possibly a half-written file behind it; killing that to satisfy
   * a number is a worse answer than letting the count drain down to the new cap
   * as turns finish on their own.
   */
  setCap(max: number | undefined): void {
    const next = Math.max(1, Math.floor(max ?? this.defaultCap));
    if (!Number.isFinite(next) || next === this.cap) return;
    const raised = next > this.cap;
    this.cap = next;
    if (raised) this.pump();
  }

  /**
   * Apply `AppSettings.reviewersSkipCap`. Turning it on pumps for the same
   * reason raising the cap does: reviewers may be parked RIGHT NOW.
   */
  setReviewersSkipCap(on: boolean | undefined): void {
    const next = on === true;
    if (next === this.reviewersSkipCap) return;
    this.reviewersSkipCap = next;
    if (next) this.pump();
    this.publishScheduler();
  }

  /** The cap in force — what a `queued` chat is queued behind. */
  get maxActive(): number {
    return this.cap;
  }

  /* ------------------------------------------------------------ pause */

  /** The global pause in force, if any. */
  get pause(): PauseState | undefined {
    return this.pauseState;
  }

  /**
   * Re-arm a pause that was in force when the process last stopped, WITHOUT
   * interrupting anything — at boot there is nothing running to interrupt, and
   * this must land before `RestartResumeService` sends its continuations or
   * they would start turns the human deliberately held.
   */
  restorePause(state: PauseState): void {
    this.pauseState = state;
    this.publishScheduler();
  }

  /** Per-project pauses in force, keyed by project id. */
  get projectPauseStates(): Record<string, PauseState> {
    return Object.fromEntries(this.projectPauses);
  }

  /** {@link restorePause} for the per-project pauses. */
  restoreProjectPauses(states: Record<string, PauseState>): void {
    this.projectPauses = new Map(Object.entries(states));
    this.publishScheduler();
  }

  /** Per-chat pauses in force, keyed by chat id. */
  get chatPauseStates(): Record<string, PauseState> {
    return Object.fromEntries(this.chatPauses);
  }

  /** {@link restorePause} for the per-chat pauses. */
  restoreChatPauses(states: Record<string, PauseState>): void {
    this.chatPauses = new Map(Object.entries(states));
    this.publishScheduler();
  }

  /**
   * Pause one chat: interrupt its turn if one is open and hold whatever it is
   * sent next — a peer's `chat_send`, a PR review round, a usage-limit resume —
   * until it is resumed. A chat with no turn open is simply held.
   */
  async pauseChat(chatId: string, onArmed?: (state: PauseState) => Promise<void>): Promise<PauseState> {
    const existing = this.chatPauses.get(chatId);
    if (existing) return existing;
    const session = this.sessions.get(chatId);
    const live = session && this.slots.isTurnLive(session) ? [session] : [];
    const state: PauseState = { since: this.now(), interrupted: live.map((s) => s.chatId) };
    this.chatPauses.set(chatId, state);
    this.publishScheduler();
    await onArmed?.(state).catch(log.swallow("pause not saved; a restart will not know of it", { chatId }));
    await this.interruptBounded(live);
    return state;
  }

  /** Lift one chat's pause — {@link resumeAll}, scoped. */
  resumeChat(chatId: string, first: string[] = []): void {
    const state = this.chatPauses.get(chatId);
    if (!state) return;
    this.chatPauses.delete(chatId);
    this.liftPause(state.interrupted, first);
  }

  /**
   * Pause one project: interrupt its open turns and hold its chats, exactly as
   * {@link pauseAll} does for everything. Other projects keep running and keep
   * their slots — a paused project's chats simply stop being admitted.
   */
  async pauseProject(
    projectId: string,
    onArmed?: (state: PauseState) => Promise<void>,
  ): Promise<PauseState> {
    const existing = this.projectPauses.get(projectId);
    if (existing) return existing;
    const live = [...this.sessions.values()].filter(
      (s) => s.projectId === projectId && this.slots.isTurnLive(s),
    );
    const state: PauseState = { since: this.now(), interrupted: live.map((s) => s.chatId) };
    this.projectPauses.set(projectId, state);
    this.publishScheduler();
    await onArmed?.(state).catch(log.swallow("pause not saved; a restart will not know of it", { projectId }));
    await this.interruptBounded(live);
    return state;
  }

  /** Lift one project's pause — {@link resumeAll}, scoped. */
  resumeProject(projectId: string, first: string[] = []): void {
    const state = this.projectPauses.get(projectId);
    if (!state) return;
    this.projectPauses.delete(projectId);
    this.liftPause(state.interrupted, first);
  }

  /**
   * Stop every open turn and close the queue.
   *
   * WHY INTERRUPT AND NOT FREEZE. Neither runtime can suspend a turn: Claude's
   * SDK has `interrupt()`, Codex has `turn/interrupt`, and both END the turn.
   * Suspending the process tree instead would leave a provider stream open
   * with nobody reading it, which times out into an error on resume — strictly
   * worse than a clean interrupt the chat can be told about.
   *
   * The state is set BEFORE the interrupts are awaited: each one settles
   * through a turn-end handler, and that handler must already see the pause or
   * it would chain the next queued message straight into a fresh turn.
   *
   * Every turn-live chat is interrupted, including ones blocked on a human or
   * on `watch_pr` — those wake on their own when CI answers, and a pause that
   * let them is not a pause.
   *
   * `onArmed` runs once the gate is shut and BEFORE any interrupt is awaited,
   * so the caller can persist the pause first. An interrupt has no deadline of
   * its own; if persisting waited on them, a provider that never answered
   * would leave the pause unrecorded, and a restart in that window would come
   * back unpaused and have `RestartResumeService` restart everything. Each
   * interrupt is also bounded so the request itself cannot hang.
   */
  async pauseAll(onArmed?: (state: PauseState) => Promise<void>): Promise<PauseState> {
    if (this.pauseState) return this.pauseState;
    const live = [...this.sessions.values()].filter((s) => this.slots.isTurnLive(s));
    this.pauseState = { since: this.now(), interrupted: live.map((s) => s.chatId) };
    this.publishScheduler();
    await onArmed?.(this.pauseState).catch(log.swallow("pause not saved; a restart will not know of it"));
    await this.interruptBounded(live);
    return this.pauseState;
  }

  private async interruptBounded(live: LiveSession[]): Promise<void> {
    // Settled, not all: one provider refusing must not leave the rest running.
    await Promise.allSettled(
      live.map((s) =>
        Promise.race([
          this.interrupt(s.chatId),
          new Promise<void>((resolve) => setTimeout(resolve, this.stopTimeoutMs).unref?.()),
        ]),
      ),
    );
  }

  /** Record that "kill processes" ran during this pause, for the resume note. */
  markKilled(chatIds: string[]): PauseState | undefined {
    if (!this.pauseState) return undefined;
    const killed = new Set([...(this.pauseState.killed ?? []), ...chatIds]);
    this.pauseState = { ...this.pauseState, killedAt: this.now(), killed: [...killed] };
    this.publishScheduler();
    return this.pauseState;
  }

  /**
   * Lift the pause. `first` jumps those chats to the head of the queue — the
   * ones the pause cut off mid-task go before work that merely arrived while
   * it was in force — and the queue then drains under the ordinary cap.
   */
  resumeAll(first: string[] = []): void {
    if (!this.pauseState) return;
    const { interrupted } = this.pauseState;
    this.pauseState = undefined;
    this.liftPause(interrupted, first);
  }

  /** The shared tail of {@link resumeAll} and {@link resumeProject}. */
  private liftPause(interrupted: string[], first: string[]): void {
    // An interrupted chat whose resume note never landed is parked with
    // nothing to say. Admitted, it would open a turn on an empty prompt. One
    // the OTHER pause also cut off stays parked: that pause still owes it a note.
    for (const id of interrupted) {
      const session = this.sessions.get(id);
      if (first.includes(id) || session?.status !== "queued" || session.outbox.length > 0) continue;
      if (this.slots.interruptedByPause(session)) continue;
      this.dequeue(id, "start");
      session.activity.unqueued(this.now());
      this.setStatus(session, "idle", { state: "idle" });
    }
    // Same tier as the rest of the starts, so "first" is done with the
    // tie-break: date them before everything already parked.
    const oldest = Math.min(...this.queue.map((e) => e.since), this.now());
    first.forEach((id, i) => {
      const entry = this.queue.find((e) => e.chatId === id && e.kind === "start");
      if (entry) entry.since = oldest - first.length + i;
    });
    this.pump();
    this.publishScheduler();
  }

  /**
   * The human override: admit one parked chat NOW, past the cap and past every
   * entry that outranks it. Returns whether anything was admitted.
   *
   * Over the cap on purpose. The tiers are a guess at what matters most; the
   * human pressing this knows better, and a chat they are sitting in front of
   * waiting behind a dozen cold starts is exactly the case the guess gets
   * wrong. The overshoot is the same as lowering the cap — nothing is
   * preempted, and `admission` admits nothing more until load drops back
   * under it.
   *
   * Refused while paused: the pause is a promise that nothing starts, and its
   * resume note is built from who it interrupted. Resume first.
   */
  runNow(chatId: string): boolean {
    if (this.slots.pauseFor(this.sessions.get(chatId))) return false;
    const entry = this.queue.find((e) => e.chatId === chatId);
    if (!entry) return false;
    const session = this.sessions.get(chatId);
    this.queue = this.queue.filter((e) => e !== entry);
    if (entry.kind === "start") {
      if (!session || session.status !== "queued") {
        this.publishScheduler();
        return false;
      }
      this.startTurn(session);
    } else {
      // Reserve before granting, exactly as `drainQueue` does — otherwise the
      // chat counts as still blocked until the grant's continuation runs.
      if (session && this.slots.isTurnLive(session)) {
        session.slotReserved = true;
        session.onLentSlot = false;
        session.activity.unblocked(RESUME_SLOT_ID, this.now());
      }
      entry.grant?.();
    }
    this.publishScheduler();
    return true;
  }

  /**
   * `stop()` for the pause's "kill processes": the same teardown, but work
   * parked behind the pause survives it. A plain `stop()` empties the outbox
   * and drops the chat from the queue, which here would silently discard every
   * message that arrived while paused — the exact work resume exists to run.
   */
  async stopKeepingQueued(chatId: string): Promise<void> {
    const session = this.sessions.get(chatId);
    if (!session) return;
    const held = session.outbox.splice(0); // Out of `stop`'s sight, which would carry out a "Clear context" ahead of it.
    const wasQueued = session.status === "queued" || this.slots.isQueuedToStart(chatId);
    await this.stop(chatId);
    if (held.length === 0 && !wasQueued) return;
    session.outbox = [...held, ...session.outbox];
    if (this.slots.pauseFor(session)) this.parkForPause(session);
    else this.schedule(session);
  }

  /** Park a session as `queued` behind the pause. */
  private parkForPause(session: LiveSession): void {
    this.enqueueStart(session);
    session.activity.queued(this.now());
    this.setStatus(session, "queued");
  }

  /** What is running and what is waiting, for the scheduler panel. */
  schedulerSnapshot(): SchedulerSnapshot {
    return this.slots.schedulerSnapshot();
  }

  /**
   * Broadcast the snapshot, coalesced. `setStatus` calls this, and it runs on
   * every tool start in every chat — a burst of those collapses into one frame
   * rather than one per transition.
   */
  private publishScheduler(): void {
    if (this.schedulerTimer) return;
    this.schedulerTimer = setTimeout(() => {
      this.schedulerTimer = undefined;
      this.bus.publish({ type: "scheduler", snapshot: this.schedulerSnapshot() });
    }, 150);
    this.schedulerTimer.unref?.();
  }

  /**
   * Apply the idle-purge window (`AppSettings.idleSessionMinutes`). `undefined`
   * falls back to the boot value, exactly like {@link setCap}.
   *
   * `0` switches the sweep OFF, and is the one value that does not mean "use the
   * default" — a cap of zero is nonsense, but an idle window of zero is a
   * coherent request to never purge.
   */
  setIdleTimeout(minutes: number | undefined): void {
    this.idleMs = Math.max(0, Math.floor(minutes ?? this.defaultIdleMinutes)) * 60_000;
  }

  /** The idle window in force, in minutes. `0` = the sweep is off. */
  get idleTimeoutMinutes(): number {
    return this.idleMs / 60_000;
  }

  /**
   * Retire the subprocess of every session that has sat idle past the window.
   *
   * WHY AUTOMATIC, when the process counter deliberately is not. The counter
   * exists so a human can see and reap; that stays. But the thing being reaped
   * here costs nothing to lose: `stop()` re-arms `resumeSessionId`, so the next
   * message resumes the SDK session and the model's context comes back with it.
   * What a purge actually costs is the spin-up on that next message — a latency,
   * not a loss — against ~1.3 GB per chat held indefinitely otherwise.
   *
   * SHELLS SURVIVE. `stop()` does not touch `terminals`, and that asymmetry is
   * the point: a chat parked for someone to test against a dev server it started
   * has to still have the dev server when they come back. Only `drop()` (the
   * chat was deleted) and the explicit reap button take those.
   *
   * Sessions that never started are skipped rather than stopped — there is no
   * subprocess behind them, and `stop()` on one would emit a "Session ended"
   * for a session that never began.
   */
  /**
   * Run the idle sweep NOW.
   *
   * Public so the timer isn't the only way to reach it: tests drive it by hand
   * against a controlled clock, which is the only way to assert the policy
   * without waiting a real half hour or racing a background interval.
   */
  sweep(): void {
    this.sweepIdleSessions();
  }

  private sweepIdleSessions(): void {
    if (this.idleMs <= 0) return;
    const cutoff = this.now() - this.idleMs;
    for (const [chatId, session] of this.sessions) {
      if (!RETIRABLE_STATUS.has(session.status) || !session.started) continue;
      if (session.idleSince === undefined || session.idleSince > cutoff) continue;
      // `switching` is what makes `onDone` settle back to idle QUIETLY instead
      // of publishing an `attention-add` of kind `done`. Without it every swept
      // chat raises "Task done — Session ended", which the notifier and
      // PushService both fan out: ten chats parked over an evening would be ten
      // phone buzzes at half-hour offsets, for something that costs nothing but
      // a slower next message. Retired is not finished.
      //
      // Also what keeps the sweep from repeating itself: `onDone` clears
      // `started`, so the next pass skips this session on the guard above.
      session.switching = true;
      // Best-effort: a chat that refuses to stop is retried next sweep.
      void this.stop(chatId).catch(log.swallow("idle session stop failed", { chatId }));
      // The shells survive (above), but a backend that provisioned a machine
      // for this chat gets to decide whether that machine should keep running
      // for a chat nobody is talking to. Its shells come back on the next
      // command either way — TerminalService re-opens an exited one.
      this.terminalBackends?.chatIdle({ chatId, projectId: session.projectId });
    }
  }

  /**
   * Re-read the idle window from the settings file, alongside the cap.
   *
   * Same shared-`config/` reason as {@link refreshCap}: two instances, one
   * settings file, separate brokers.
   */
  private refreshIdleTimeout(): void {
    void this.store
      .getSettings()
      .then((s) => this.setIdleTimeout(s.idleSessionMinutes))
      // Unreadable config: keep the window in force.
      .catch(log.swallow("idle timeout refresh failed"));
  }

  /**
   * Re-read the cap from the settings file, off the admission path.
   *
   * `PUT /api/settings` hands the new cap straight to THIS process's broker, and
   * for a single instance that is the whole story. But `config.json` lives in the
   * SHARED config root while `data/` does not (see RUNNING.md): the installed app
   * on 4318 and a `pnpm dev` on 4319 read the same settings file and run separate
   * brokers. Without this, saving the cap on one of them leaves the other showing
   * a number that is not in force on the instance you are looking at, until it is
   * restarted.
   *
   * Fire-and-forget rather than awaited because both callers are synchronous
   * admission decisions that must not grow an await: the read lands microseconds
   * later, and `setCap` pumps if it turns out the cap went up — so a chat that
   * queued against a stale cap is released the moment the fresh one arrives. The
   * token limits in this same settings section have never had the problem, since
   * `withinOverallContextBudget` re-reads per turn; this gives the cap the same
   * property without making `schedule()` async.
   *
   * Unthrottled on purpose: it is one small JSON read per admission decision —
   * the same read `withinOverallContextBudget` already does at every turn start —
   * and a time-based skip would trade that for a window where the cap you just
   * saved on the other instance visibly isn't in force yet.
   */
  private refreshCap(): void {
    void this.store
      .getSettings()
      .then((s) => {
        this.setCap(s.maxActiveSessions);
        this.setReviewersSkipCap(s.reviewersSkipCap);
      })
      // Unreadable config: keep the cap in force.
      .catch(log.swallow("session cap refresh failed", undefined, { every: 10 * 60_000 }));
  }

  /** How many chats are using one of the `maxActiveSessions` slots right now. */
  activeCount(): number {
    return this.slots.activeCount();
  }

  /** Resolve when a chat reaches `status` via a future event (test helper). */
  waitFor(chatId: string, status: ChatStatus, timeoutMs = 2_000): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const off = this.bus.on("chat-status", (e) => {
        if (e.chatId === chatId && e.status === status) {
          clearTimeout(timer);
          off();
          resolve();
        }
      });
      const timer = setTimeout(() => {
        off();
        reject(new Error(`timeout waiting for ${chatId} → ${status}`));
      }, timeoutMs);
    });
  }

  /** Tear down every session (process teardown). */
  async dispose(): Promise<void> {
    if (this.idleSweep) {
      clearInterval(this.idleSweep);
      this.idleSweep = undefined;
    }
    if (this.schedulerTimer) {
      clearTimeout(this.schedulerTimer);
      this.schedulerTimer = undefined;
    }
    await Promise.all([...this.sessions.keys()].map((id) => this.stop(id)));
    // `setStatus(done)` is deliberately non-blocking during ordinary event
    // handling. Teardown is the one place it must be durable before exit, or a
    // graceful Dispatch restart can resurrect the preceding running color.
    await Promise.all(
      [...this.sessions.values()].map((session) => session.writeChain.catch(() => {})),
    );
    this.sessions.clear();
    this.queue = [];
  }

  /* -------------------------------------------------------- scheduling */

  private schedule(session: LiveSession): void {
    // Cheap and off the critical path — see refreshCap. A cap raised by the OTHER
    // instance reaches this one here rather than only at its next restart.
    this.refreshCap();
    // A turn is already active → inject the buffered message(s) as steering.
    if (session.started && this.slots.isTurnLive(session)) {
      // Paused with a turn still open means its interrupt hasn't landed (or the
      // provider refused it). Steering it would hand the agent new work through
      // the side door, so the message waits in the outbox; the turn-end handler
      // parks the chat as `queued` once the turn settles.
      if (this.slots.pauseFor(session)) {
        this.setStatus(session, session.status);
        return;
      }
      this.flushOutbox(session);
      // Re-publish the current status so the client's "N queued" chip reflects the
      // just-injected message immediately (it decrements again as the SDK consumes).
      this.setStatus(session, session.status);
      return;
    }
    // Otherwise this message must START a turn → needs a free active slot.
    // A free slot is not enough on its own: something already parked may
    // outrank this start (a resume, a chat somebody is waiting on), and taking
    // the slot past it would be the FIFO the tiers replace.
    const admission = this.slots.pauseFor(session) ? undefined : this.slots.admission(session.chatId);
    if (
      admission &&
      (this.slots.uncapped(session) || !this.slots.outranked({ chatId: session.chatId, kind: "start", human: false }))
    ) {
      this.startTurn(session, admission === "lent");
    } else {
      this.enqueueStart(session);
      session.activity.queued(this.now());
      this.setStatus(session, "queued");
    }
  }

  private startTurn(session: LiveSession, lent = false): void {
    this.queue = this.queue.filter((e) => !(e.chatId === session.chatId && e.kind === "start"));
    session.onLentSlot = lent;
    session.turnOpen = true;
    session.explicitInterruptPending = false;
    if (!session.started) {
      // Before `startQuery`, which awaits first: a message in that gap started a second process.
      session.started = true;
      void this.startQuery(session, (session.startToken = {}));
    } else {
      // Alive but idle → begin a fresh turn on the existing subprocess.
      this.flushOutbox(session);
    }
    session.activity.turnStart(this.now());
    this.setStatus(session, "running", { state: "thinking", label: "thinking…" });
  }

  /** Asked by a start after each wait: has the session been stopped or forked since? */
  private calledOff(session: LiveSession, start: object): boolean {
    if (session.startToken === start) return false;
    // `stop` cleaned up before this start copied its skills in. A newer start shares them.
    if (!session.startToken) cleanupSkills(session);
    return true;
  }

  private async startQuery(session: LiveSession, start: object): Promise<void> {
    if (!(await this.withinOverallContextBudget(session, start)) || this.calledOff(session, start)) return;
    // Checked for EVERY provider, Claude included. Claude used to skip it
    // because it was the fallback and so was assumed always present; nothing
    // is assumed present now. `sendMessage` refused already if the provider
    // was gone then — this catches a provider that went away while the start
    // sat in the admission queue.
    const resolved = await this.resolveHarness(session);
    if (this.calledOff(session, start)) return;
    if (!resolved.ok) return this.onProviderUnavailable(session, resolved.unavailable);
    await this.startHarnessSession(session, resolved.harness, start);
  }

  private flushOutbox(session: LiveSession): void {
    if (session.harnessSession) {
      const live = session.harnessSession;
      const asCalls = this.controlTurns(session);
      for (const item of session.outbox) {
        // A queued `/compact` or `/clear` reaches the runtime the way it wants
        // it. Only under `controlTurns`: elsewhere it stays the text it was, the
        // shape a not-yet-started Codex chat has always been handed.
        if (item.command && asCalls) {
          const run =
            item.command.kind === "compact"
              ? live.compact(item.command.focus)
              : live.clear
                ? live.clear()
                : Promise.resolve(live.send({ text: item.text, priority: item.priority }));
          void run.catch((err: unknown) =>
            this.bus.publish({
              type: "error",
              chatId: session.chatId,
              message: `${item.command!.kind} failed`,
              detail: err instanceof Error ? err.message : String(err),
            }),
          );
          continue;
        }
        session.harnessSession.send({
          text: outboxText(item),
          images: this.media.resolveHarnessImages(session.chatId, item.images),
          priority: item.priority,
          effort: session.effort,
        });
      }
      session.opening?.sent.push(...session.outbox);
      session.outbox = [];
    }
  }

  /**
   * Does this chat's runtime take `/compact` and `/clear` as turns of their own
   * (see `HarnessCapabilities.controlTurns`)? Asked of the CONFIGURED kind, so
   * it holds before a session exists — a compaction asked of a chat that has
   * not started yet is exactly the case that has to queue.
   */
  private controlTurns(session: LiveSession): boolean {
    return Boolean(this.harnesses?.find(session.harnessKind)?.capabilities.controlTurns);
  }

  /**
   * Hand the `/`-menu catalog this session's own command list, from the
   * runtime's `init`. Without it the menu's built-in half never populates and
   * the UI's "built-in commands appear once this chat has run a turn" is a
   * promise nothing keeps.
   *
   * Never throws and never blocks — a menu one entry short is not worth failing
   * a turn over.
   */
  private async snapshotSlashCommands(session: LiveSession): Promise<void> {
    if (!this.slashCommands) return;
    try {
      const commands = await session.harnessSession?.slashCommands?.();
      // Keyed by project: the list includes the skills this session
      // discovered, which are this project's — see `slash-commands.ts`.
      if (commands?.length) this.slashCommands.recordRuntimeCommands(commands, session.projectId);
    } catch {
      /* the menu falls back to what Dispatch can derive from disk */
    }
  }

  /**
   * Resolve the session's provider, waiting out plugin activation first.
   *
   * An INSTALLED provider plugin activates in `warm()`, after listen. A chat on
   * it that is sent to in that window must wait for it rather than be refused
   * as "unregistered" for a provider that is a second away from registering.
   * Built-ins register before the port opens, so they never wait.
   */
  private async resolveHarness(session: LiveSession): Promise<HarnessResolution> {
    if (!this.harnesses) {
      return {
        ok: false,
        unavailable: {
          code: PROVIDER_UNAVAILABLE,
          provider: session.harnessKind,
          reason: "unregistered",
          message: "Harness registry is not configured.",
        },
      };
    }
    if (session.harnessKind && !this.harnesses.find(session.harnessKind)) {
      await this.plugins?.activationSettled?.();
    }
    if (!this.logins || !session.harnessKind) return this.harnesses.resolve(session.harnessKind);
    // The account THIS chat runs under, worked out the way the session build
    // does — a second login must be judged by its own probe, not the default's.
    const settings = await this.store.settingsOrNull();
    const account = accountOf(
      chatSubscription(settings, { harness: session.harnessKind, subscriptionId: session.subscriptionId }),
    );
    return this.harnesses.resolve(session.harnessKind, {
      login: await this.logins.current(session.harnessKind, account),
    });
  }

  /** Throw {@link ProviderUnavailableError} unless the session's provider can run it. */
  private async assertProviderAvailable(session: LiveSession): Promise<void> {
    const resolved = await this.resolveHarness(session);
    if (!resolved.ok) throw new ProviderUnavailableError(resolved.unavailable);
  }

  /**
   * A turn reached its start and the provider cannot run it.
   *
   * Settles like `onError` — status `error`, an error notice on the transcript,
   * the `error` event tagged `provider-unavailable` — because that is what is
   * PERSISTED and therefore what a reload shows. What it must never do is
   * touch `chat.harness`: the chat stays on its provider, and the next send
   * after the provider is back simply works.
   */
  private onProviderUnavailable(session: LiveSession, unavailable: ProviderUnavailable): void {
    session.abortController = undefined;
    // The message that asked for this turn is dropped, not kept for later.
    // Delivering it whenever the provider happens to return — maybe tomorrow,
    // into a conversation that has moved on — would be a turn nobody asked for
    // at that moment. Its row stays in the transcript beside the notice.
    dropOutbox(session, { usage: this.usage, patchChat: (patch) => this.patchChat(session.chatId, patch) });
    this.onError(session, new ProviderUnavailableError(unavailable));
  }

  /** Start a chat's runtime through its provider's harness adapter. */
  private async startHarnessSession(session: LiveSession, harness: Harness, start: object): Promise<void> {
    session.abortController = new AbortController();
    try {
      const setup = await this.buildOptions(session);
      if (this.calledOff(session, start)) return;

      // Dispatch's own servers travel to the harness in their own field, so the
      // adapter can attach them the way its runtime wants (in-process object vs
      // HTTP URL) without having to recognise them by name in a merged map.
      const managerServers = session.managerMcp?.servers ?? {};
      // A project that declares `dispatch-<category>` by hand must not shadow
      // or duplicate the real one.
      const mcpServers = Object.fromEntries(
        // The whole `dispatch-` namespace, not just the categories: a declared
        // `dispatch-plugin-<id>` would otherwise reach a session in which that
        // plugin has no tool server of its own (activated late, every tool
        // denied by the mode) and pass for it.
        Object.entries(setup.mcpServers).filter(([name]) => !isReservedServerName(name)),
      );

      let managerMcp: HarnessSessionSpec["managerMcp"];
      if (
        harness.capabilities.managerTransport === "in-process" &&
        Object.keys(managerServers).length
      ) {
        managerMcp = { transport: "in-process", servers: managerServers };
      } else if (harness.capabilities.managerTransport === "http") {
        // One live context per session — the grant is per-chat, not
        // per-category — handed over explicitly by `buildOptions`. Never read
        // off the merged map: a project that declares `dispatch-<category>` by
        // hand puts a plain `{url}` there, which once left a Codex session
        // with NO Dispatch tools at all, silently.
        const context = session.managerMcp?.context;
        if (context && this.managerMcp) {
          session.managerGrant?.revoke();
          const grant = this.managerMcp.mint(session.chatId, () => context);
          session.managerGrant = grant;
          managerMcp = {
            transport: "http",
            token: grant.token,
            tokenEnvVar: grant.tokenEnvVar,
            // One URL per category the session actually has: a category with no
            // bound tool is absent here too, so Codex never dials an endpoint
            // that would answer with an empty tool list.
            urls: Object.fromEntries(
              Object.keys(managerServers).map((name) => [name, grant.urlFor(name)]),
            ),
          };
        }
      }

      // `buildOptions` described Dispatch's servers as built — in-process. This
      // runtime may get them over HTTP, or (no grant minted) not at all; the
      // disclosure must say what was actually attached.
      if (session.pendingSentContext) {
        const pending = session.pendingSentContext;
        pending.mcpServers = pending.mcpServers.flatMap((s) =>
          s.origin !== "dispatch"
            ? [s]
            : !managerMcp
              ? []
              : managerMcp.transport === "http"
                ? [{ ...s, transport: "http" }]
                : [s],
        );
        // Only a runtime with named agents reads `spec.agent`; Codex and ACP
        // take the append alone, so an agent section there would disclose
        // something that never reached the model. The same capability decides
        // whether `setHarness` keeps a chat's agent pin at all.
        if (!harness.capabilities.subagents) {
          pending.sections = pending.sections.filter((s) => s.id !== "agent");
        }
      }
      const appSettings = await this.store.settingsOrNull();
      const contextTokenLimit = this.compactThreshold(session, appSettings);
      // What this spawn enforces — see `refreshContextLimit` and `meterWindow`.
      session.compactLimit = contextTokenLimit;
      session.compactWindowHint = appSettings?.autoCompact?.window;
      const sshEnv = await this.sshKeys?.envFor(session.chatId, session.projectId).catch(() => undefined);
      const spec: HarnessSessionSpec = {
        cwd: setup.cwd,
        permissionMode: setup.permissionMode,
        effort: session.effort,
        model: session.modelOverride,
        systemPromptAppends: setup.append ? [setup.append] : [],
        agent: setup.agent,
        mcpServers,
        managerMcp,
        allowedTools: session.allowedTools,
        disallowedTools: session.deniedTools,
        // Every skill exposed, not only the ones materialized this time: a
        // repo that ships its own copy of each left that list empty, and the
        // Claude adapter enables skills off this one.
        skills: session.exposedSkills ?? [],
        resumeSessionId: session.resumeSessionId,
        forkAtId: session.forkAtUuid,
        fork: session.fork,
        autoCompact: appSettings?.autoCompact?.enabled ?? true,
        // Raw: a window-triggered runtime (Claude) combines it with the limit;
        // the rest ignore it.
        autoCompactWindow: session.compactWindowHint,
        contextTokenLimit,
        contextWindow: session.contextWindow,
        abortSignal: session.abortController.signal,
        account: session.account,
        // The chat's own ssh-agent. Resolved per spawn but stable per chat, so a
        // retired-and-resumed session keeps pointing at the same listener.
        ...(sshEnv && Object.keys(sshEnv).length ? { env: sshEnv } : {}),
        // Every Dispatch guard, composed — see `buildToolGuard`. Its refusals
        // come back from the adapter as `guard-blocked`, which becomes the
        // persisted "Blocked: …" notice and drives restart-turn recovery.
        toolGuard: this.guards.buildToolGuard(session),
      };

      // A posture whose entire point is its denylist needs TWO things from a
      // runtime, and they fail independently:
      //
      //   - `preToolGuard` — refuse BEFORE the call. Codex can only catch a
      //     violation on sighting, which is an acceptable degradation for the
      //     workflow guard (an interrupted `git push` has still been seen) and
      //     not for this: by the time a `worktree` call is sighted, the
      //     worktree exists.
      //   - `guardsMcpToolNames` — see the call under its qualified
      //     `mcp__server__tool` name. ACP vetoes in time but its permission
      //     requests carry no server, so `mcp__dispatch-workspace__worktree`
      //     never matches and the call becomes a prompt a human can approve.
      //     Nearly everything this posture denies is namespaced.
      //
      // Either missing and the posture is decoration, so refuse loudly and
      // name the fix rather than run a project-less chat under a rule that
      // isn't holding.
      const caps = harness.capabilities;
      if (isProtectedMode(session.modeId) && !(caps.preToolGuard && caps.guardsMcpToolNames)) {
        // Name the runtimes that CAN hold it, from what is actually installed —
        // not "Claude", which may not be installed, logged in or wanted here
        // (#422: Dispatch has to be usable with no Claude at all).
        const able = (this.harnesses?.list() ?? [])
          .filter(
            (h) =>
              h.kind !== harness.kind &&
              h.capabilities.preToolGuard &&
              h.capabilities.guardsMcpToolNames &&
              h.runtime().available,
          )
          .map((h) => providerFor(h.kind).label);
        throw new Error(
          `${session.modeName ?? session.modeId} mode cannot run on ${providerFor(harness.kind).label}: ` +
            (caps.preToolGuard
              ? "that runtime cannot tell which MCP tool a call is for until after it runs, " +
                "and almost everything this posture denies is an MCP tool."
              : "that runtime cannot refuse a tool call before it runs, and this posture is " +
                "nothing but a list of calls to refuse.") +
            (able.length
              ? ` Switch this chat to a runtime that can (${able.join(", ")}) from the ` +
                "composer's provider picker."
              : " No runtime installed here can enforce it: one has to refuse a call before it " +
                "runs and see which MCP tool the call is for."),
        );
      }
      if (this.calledOff(session, start)) return;
      session.harnessSession = harness.createSession(spec);
      log.info("session started", { chatId: session.chatId, harness: harness.kind,
        resumed: session.resumeSessionId ? true : undefined, fork: session.fork || undefined });
      beginOpening(session);
      this.flushOutbox(session);
      session.runLoop = this.consumeHarness(session);
    } catch (err) {
      if (this.calledOff(session, start)) return log.debug("a start that was called off failed", { chatId: session.chatId, err });
      session.managerGrant?.revoke();
      session.managerGrant = undefined;
      this.onError(session, err);
    }
  }

  private pump(): void {
    // Nothing parked → nothing to do, and this returns BEFORE `refreshCap` on
    // purpose. `setStatus` pumps on every transition now (a chat going blocked
    // frees a slot, and that is not a turn ending, so no other caller would
    // notice), which makes this the hottest path in the broker; without the
    // early-out every tool call in every chat would cost a settings-file read.
    // With the queue empty there is also nothing a fresh cap could release.
    if (this.queue.length === 0) return;
    // Re-entrancy guard: `startTurn` below calls `setStatus`, which pumps. The
    // recursion terminates — each level shifts the queue — but a nested drain
    // would run the outer loop's `activeCount` against a queue it no longer
    // owns. One pump at a time; the outer loop sees every change anyway.
    if (this.pumping) return;
    this.pumping = true;
    try {
      this.drainQueue();
    } finally {
      this.pumping = false;
    }
  }

  private drainQueue(): void {
    // Paused: the queue is closed, not merely full. `resumeAll` re-pumps.
    if (this.pauseState) return;
    // The other half of the reconciliation: a slot just freed, so if the cap moved
    // under us this is the moment a parked chat should notice. `setCap` re-enters
    // `pump` on a raise, and a no-change `setCap` returns before it does — so this
    // cannot recurse.
    this.refreshCap();
    // A resume whose chat ALREADY holds a slot — a subagent kept it working, or
    // a reservation from an earlier grant is in place — needs no free slot. It
    // is not admission, it is a held answer with nothing left to wait for; and
    // counting it against the cap it is itself filling would never clear.
    for (const entry of [...this.queue]) {
      if (entry.kind !== "resume") continue;
      const session = this.sessions.get(entry.chatId);
      if (session && this.slots.holdsSlot(session) && !this.slots.pauseFor(session)) {
        this.queue = this.queue.filter((e) => e !== entry);
        session.activity.unblocked(RESUME_SLOT_ID, this.now());
        entry.grant?.();
      }
    }
    // The first ADMISSIBLE entry in tier order, not the head: a chat with a
    // sponsor (below) fits where a cold start does not, and stopping at the
    // head would leave a sponsored reviewer parked behind an unsponsored start.
    for (;;) {
      let admission: "slot" | "lent" | undefined;
      // A paused project's entries stay where they are — the queue is closed to
      // them, not to everyone behind them.
      const entry = this.slots.orderedQueue().find(
        (e) =>
          !this.slots.pauseFor(this.sessions.get(e.chatId)) &&
          (admission = this.slots.admission(e.chatId)) !== undefined,
      );
      if (!entry) break;
      this.queue = this.queue.filter((e) => e !== entry);
      const session = this.sessions.get(entry.chatId);
      if (entry.kind === "start") {
        if (!session || session.status !== "queued") continue;
        this.startTurn(session, admission === "lent");
        continue;
      }
      // A resume. Reserve BEFORE granting: the grant resolves a promise whose
      // continuation runs after this loop, so without the reservation the next
      // iteration would count the chat as still blocked and admit over it.
      if (session && this.slots.isTurnLive(session)) {
        session.slotReserved = true;
        session.onLentSlot = admission === "lent";
        session.activity.unblocked(RESUME_SLOT_ID, this.now());
      }
      entry.grant?.();
    }
    this.publishScheduler();
  }

  /* ------------------------------------------------------ queue ordering */

  private enqueueStart(session: LiveSession): void {
    if (this.slots.isQueuedToStart(session.chatId)) return;
    this.queue.push({ chatId: session.chatId, kind: "start", since: this.now(), human: false });
  }

  /**
   * Drop every entry for a chat. A resume's grant is CALLED, not dropped: the
   * tool handler holding the answer must return, and it is returning into a
   * turn that is being torn down, so the slot it did not get is moot.
   */
  private dequeue(chatId: string, kind?: QueueEntryKind): void {
    const gone = this.queue.filter((e) => e.chatId === chatId && (!kind || e.kind === kind));
    if (gone.length === 0) return;
    this.queue = this.queue.filter((e) => !gone.includes(e));
    for (const e of gone) e.grant?.();
  }

  /**
   * Re-acquire a slot before a blocked chat's answer continues its turn.
   *
   * THE OTHER HALF OF {@link SlotRules.holdsSlot}. Releasing on block was admission-only
   * — a tool call cannot be paused, so the chat resumed the instant its call
   * returned, over the cap if its slot had been taken meanwhile. A tool call
   * cannot be paused, but its RESULT can be held, and almost every blocking
   * call is one Dispatch itself answers: the manager tools, permission prompts,
   * question cards. So they ask here before answering, and the result waits in
   * the queue as a `resume` entry. The subprocess is already idle; the hold
   * costs nothing.
   *
   * Resolves at once when the chat still holds a slot (a subagent kept it
   * working, or a reservation is already in place), when its turn is not open
   * (nothing to re-admit), or when `signal` has fired (the call is being torn
   * down). A steer while parked promotes the entry to the human tier rather
   * than granting — the message lands after the result, and the human is
   * waiting for both.
   */
  acquireSlot(chatId: string, opts: { human?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    const session = this.sessions.get(chatId);
    if (!session || !this.slots.isTurnLive(session) || this.slots.holdsSlot(session)) return Promise.resolve();
    if (opts.signal?.aborted) return Promise.resolve();
    // Already parked for an earlier call: join that entry's wait. Two parallel
    // blocking calls (a `watch_pr` and a `wait_for_chat` in one message) must
    // not become two entries — see {@link QueueEntry.grant}. A human answer
    // promotes the shared entry; the abort of ONE caller does not end the
    // other's wait, so only the grant releases joiners.
    const existing = this.queue.find((e) => e.chatId === chatId && e.kind === "resume");
    if (existing) {
      if (opts.human) existing.human = true;
      return new Promise<void>((resolve) => {
        const prior = existing.grant;
        existing.grant = () => {
          prior?.();
          resolve();
        };
        opts.signal?.addEventListener("abort", () => resolve(), { once: true });
        this.publishScheduler();
      });
    }
    return new Promise<void>((resolve) => {
      const entry: QueueEntry = {
        chatId,
        kind: "resume",
        since: this.now(),
        human: opts.human === true,
      };
      const finish = () => {
        opts.signal?.removeEventListener("abort", onAbort);
        session.steerListeners.delete(onSteer);
        resolve();
      };
      const onAbort = () => {
        // Only the FIRST caller's abort can retire the entry, and only while it
        // is the sole waiter: a joiner is still owed the grant.
        if (entry.grant !== finish) return;
        this.queue = this.queue.filter((e) => e !== entry);
        session.activity.unblocked(RESUME_SLOT_ID, this.now());
        finish();
        this.publishScheduler();
      };
      const onSteer = () => {
        entry.human = true;
        this.publishScheduler();
      };
      entry.grant = finish;
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      session.steerListeners.add(onSteer);
      this.queue.push(entry);
      // A span of its own, so the chart says "waited N minutes for a slot"
      // rather than filing that time under the tool whose answer was ready.
      session.activity.blocked(MAIN_ACTOR, RESUME_SLOT_ID, "queued", "slot", this.now());
      // "Back in the queue", never "waiting": the status stays `waiting` for
      // the broker's sake (the turn is live, so a message still steers it), but
      // the client draws this chat as Queued off the scheduler snapshot — and a
      // label that said "waiting" beside that read as the same state as a chat
      // parked in `watch_pr`, when this one's answer is ready and Run now
      // would let it finish.
      this.setStatus(session, session.status, {
        state: "tool",
        label: "back in the queue for a slot",
      });
      this.pump();
    });
  }

  /**
   * Whether `waiter` has a blocking call parked on chat `target` right now
   * (`wait_for_chat`, `chat_ask`) — the raw registration, regardless of slots.
   * The completion notice reads it to avoid telling a parent twice.
   */
  isWaitingOn(waiter: string, target: string): boolean {
    return this.sessions.get(waiter)?.waitingOn.chats.has(target) ?? false;
  }

  /**
   * Declare (`on`) or clear what a chat's blocking call is parked on, so
   * {@link SlotRules.tierOf} can put that target first. Counted, not flagged: a subagent
   * can open a second wait while the main loop holds one.
   */
  noteWaitingOn(chatId: string, target: { chatId?: string; pr?: number }, on: boolean): void {
    const session = this.sessions.get(chatId);
    if (!session) return;
    const bump = <K,>(map: Map<K, number>, key: K | undefined) => {
      if (key === undefined) return;
      const next = (map.get(key) ?? 0) + (on ? 1 : -1);
      if (next > 0) map.set(key, next);
      else map.delete(key);
    };
    bump(session.waitingOn.chats, target.chatId);
    bump(session.waitingOn.prs, target.pr);
    // A declaration can make a queued chat admissible on the spot — the waiter
    // just offered it a slot — and nothing else would pump for that.
    if (on) this.pump();
    this.publishScheduler();
  }

  /**
   * Keep concurrently-running chats inside the app-level aggregate context
   * budget. Idle chats retain their native sessions but do not consume an active
   * execution slot; queued work is retried whenever another turn settles.
   *
   * `isTurnLive`, deliberately NOT {@link SlotRules.holdsSlot}, even though the two shared
   * one predicate until the slot cap stopped counting blocked chats. These
   * measure different things: a slot is "is work happening", and a chat parked
   * in `watch_pr` is doing none — but its context is still loaded in a live
   * subprocess and will be spent in full the moment CI answers. Letting it off
   * the token budget would admit turns against memory that is already committed.
   */
  private async withinOverallContextBudget(session: LiveSession, start: object): Promise<boolean> {
    const settings = await this.store.settingsOrNull();
    if (this.calledOff(session, start)) return false;
    const limit = settings?.harness?.contextLimits?.overallTokens;
    if (!limit) return true;
    const perChatLimit = settings?.harness?.contextLimits?.perChatTokens;
    const active = [...this.sessions.values()]
      .filter((candidate) => candidate.chatId !== session.chatId && this.slots.isTurnLive(candidate))
      .reduce(
        (sum, candidate) =>
          sum + (candidate.lastContextTokens ?? candidate.contextWindow ?? perChatLimit ?? 200_000),
        0,
      );
    if (active < limit) return true;
    session.started = false;
    this.enqueueStart(session);
    // The SECOND way a turn queues, and it arrives after `startTurn` already
    // opened the turn's `generating` span — so this both ends that and starts
    // the wait, rather than leaving the chat looking like it was thinking for
    // however long the budget took to free up.
    session.activity.queued(this.now());
    this.setStatus(session, "queued");
    this.bus.publish({
      type: "notice",
      chatId: session.chatId,
      level: "info",
      text: `Waiting for context budget (${active.toLocaleString()} / ${limit.toLocaleString()} tokens in active chats).`,
    });
    return false;
  }

  /* ---------------------------------------------------------- consume */

  private async consumeHarness(session: LiveSession): Promise<void> {
    const live = session.harnessSession;
    if (!live) return;
    try {
      for await (const event of live.events) {
        if (session.harnessSession !== live) break;
        await this.handleHarnessEvent(session, event);
      }
      if (session.harnessSession === live) this.onDone(session);
    } catch (err) {
      if (session.harnessSession === live) this.onError(session, err);
    }
  }

  /** Neutral provider events → Dispatch's persisted transcript and live wire. */
  private async handleHarnessEvent(session: LiveSession, event: HarnessEvent): Promise<void> {
    if (event.type !== "usage") session.opening = undefined; // Goose reports usage while it reloads a conversation.
    const base = {
      id: this.genId(),
      chatId: session.chatId,
      ts: this.now(),
      turn: session.turn,
      sessionId: session.sessionId,
    };
    switch (event.type) {
      case "init":
        // A cost baseline belongs to the native session that ran up the total, and
        // this is the one place every retirement is observable: `/clear`,
        // `setHarness`, a fork, anything added later — they all end with the
        // provider handing over a DIFFERENT session id here. Keying on that beats
        // remembering to clear the baseline at each call site, and it can't
        // misfire on an ordinary resume, which keeps its id (stable across turns
        // in 96 of 104 recorded chats; it moves only when a thread is retired).
        // Not `!== undefined &&`: `setHarness` REBUILDS the session with no id at
        // all while the record keeps the old provider's baseline, so "no id yet"
        // has to count as a mismatch too. A resume arrives here with its id
        // already restored from the record, so it matches and keeps its baseline.
        const retired = session.sessionId !== event.sessionId;
        if (retired) this.usage.resetBaseline(session);
        session.sessionId = event.sessionId;
        session.model = event.model ?? session.model;
        session.contextWindow = event.contextWindow ?? session.contextWindow;
        // Taken BEFORE the await: a retire-and-rebuild landing during the patch
        // would otherwise let this (old) init carry the NEW session's context.
        const sent = this.takeSentContext(session, base.id, event.tools, event.mcpServers);
        await this.patchChat(session.chatId, {
          sessionId: event.sessionId,
          ...(retired ? { costBaselineUsd: undefined, tokenBaseline: undefined } : {}),
          // Not `session.model`, the runtime's id for the pick ("opus" → "claude-opus-5-6[1m]"). Saved, it
          // became the pick: a rule set for "opus" stopped matching, and an unpinned chat was pinned.
          harness: session.harnessKind, harnessHandoff: undefined,
        });
        await this.emit(session, {
          ...base,
          sessionId: event.sessionId,
          kind: "system",
          subtype: "init",
          data: {
            harness: session.harnessKind,
            model: event.model,
            permissionMode: event.permissionMode,
            tools: event.tools,
            mcpServers: event.mcpServers,
            ...sent,
          },
        });
        // Snapshot the runtime's own `/` command list — the only source for the
        // built-ins the composer's menu offers, and one a chat that has never
        // run cannot obtain for itself. Fire-and-forget: this is a menu, and a
        // slow or unsupported answer must not hold up the turn.
        void this.snapshotSlashCommands(session);
        return;
      case "delta":
        session.streamAssistantId = event.id;
        this.bus.publish({
          type: "message-chunk",
          chatId: session.chatId,
          messageId: event.id,
          delta: event.delta,
          channel: event.channel,
        });
        return;
      case "assistant":
        session.streamAssistantId = undefined;
        this.setStatus(session, "running", { state: "responding", label: "responding" });
        await this.emit(session, {
          ...base,
          id: event.id,
          kind: "assistant",
          text: event.text,
          thinking: event.thinking,
          model: event.model ?? session.model,
          uuid: event.uuid,
          parentToolUseId: event.parentToolUseId,
          subagentType: event.subagentType,
          // What the runtime reported, else what was configured for this
          // thread — which for the main loop is a pinned agent's own effort,
          // not the chat's. `session.effort` alone showed the chat's level on
          // every row of a chat running as an agent that pinned another.
          effort: event.effort ?? this.threadEffort(session, event.parentToolUseId ?? null),
        });
        return;
      case "tool-use": {
        session.toolTurn.set(event.toolUseId, session.turn);
        // What lets the subagent cwd guard find a run's spawner on this path
        // too: a child run's id is its `Agent` call's id, and this records
        // which thread issued that call.
        this.guards.noteToolThread(session, event.toolUseId, event.parentToolUseId ?? null);
        this.cards.noteCall(session, event.toolUseId, event.name);
        // The ledger row for this call. Classified the same way the transcript
        // import classifies a historical one (see metrics-classify), so a call
        // counts identically whether it was seen live or reconstructed later.
        const use = classifyTool(event.name, event.input);
        this.usage.recordUse(session, {
          ...use,
          subagent: event.subagentType,
          toolUseId: event.toolUseId,
        });
        // …and the runtime span for the same call. `parentToolUseId` is the
        // actor: a subagent's tool call belongs to that run's timeline, not to
        // the main loop's, or a fleet of agents would read as one busy chat.
        session.activity.toolStart(
          event.parentToolUseId ?? MAIN_ACTOR,
          event.toolUseId,
          event.name,
          event.input,
          event.subagentType,
          base.ts,
        );
        const toolStatus = statusForTool(event.name, event.input);
        this.setStatus(session, toolStatus, {
          state: "tool",
          label: `${toolStatus === "waiting" ? "waiting on" : "running"} ${event.name}`,
          toolName: event.name,
          target: deriveTarget(event.input),
        });
        await this.emit(session, {
          ...base,
          kind: "tool_use",
          toolUseId: event.toolUseId,
          name: event.name,
          input: event.input,
          server: event.server ?? parseMcpToolName(event.name)?.server,
          parentToolUseId: event.parentToolUseId,
          subagentType: event.subagentType,
          effort: event.effort ?? this.threadEffort(session, event.parentToolUseId ?? null),
          uuid: event.uuid,
        });
        return;
      }
      case "tool-result": {
        const toolTurn = session.toolTurn.get(event.toolUseId);
        session.toolTurn.delete(event.toolUseId);
        this.cards.noteCallEnd(session, event.toolUseId, event.ok);
        session.activity.toolEnd(event.toolUseId, base.ts, { ok: event.ok });
        const persisted = await this.media.persistContentImages(session, event.content);
        await this.emit(session, {
          ...base,
          kind: "tool_result",
          toolUseId: event.toolUseId,
          ok: event.ok,
          isError: event.ok ? undefined : true,
          content: persisted.content,
          images: persisted.images.length ? persisted.images : undefined,
          parentToolUseId: event.parentToolUseId,
          subagentType: event.subagentType,
        });
        // Codex may report turn/completed(interrupted) before the final MCP
        // result. The result still belongs in the transcript, but it must not
        // overwrite the failed/idle state chosen by that already-ended turn.
        if (toolTurn === session.turn) {
          this.setStatus(session, "running", { state: "thinking", label: "thinking." });
        }
        return;
      }
      case "permission-request":
        // A self-gated tool asks the human itself, with its own card; a generic
        // card in front of it asks "may the agent ask you?" first — goose once
        // showed two cards for one `ask_user` before this stepped aside.
        if (session.harnessSession && SELF_GATED_TOOLS.has(event.toolName)) {
          session.harnessSession.resolvePermission(event.requestId, { decision: "allow" });
          return;
        }
        // The prompt-free list ("always allow"), the same whichever provider a
        // chat runs on.
        if (session.harnessSession && (await this.posture.autoAllows(session, event.toolName))) {
          session.harnessSession.resolvePermission(event.requestId, { decision: "allow" });
          return;
        }
        this.cards.registerHarnessPermission(
          session,
          event.requestId,
          event.toolName,
          event.input,
          {
            title: event.title,
            displayName: event.displayName,
            description: event.description ?? event.reason,
          },
          undefined,
          event.parentToolUseId ?? MAIN_ACTOR,
        );
        return;
      case "question-request": {
        const input = {
          questions: event.questions.map((q) => ({
            id: q.id,
            header: q.header,
            question: q.question,
            multiSelect: q.multiSelect,
            allowOther: q.allowOther,
            options: q.options.map((o) => ({ id: o.label, ...o })),
          })),
        };
        // Counted here because no `tool-use` ever arrives for it: the Claude
        // decoder drops the AskUserQuestion block so the transcript shows one
        // question surface, not a card plus an orphan "running" row. The direct
        // loop counted it before that same skip; without this, every question a
        // Claude chat asked vanished from the ledger when it moved to the seam.
        this.usage.recordUse(session, { ...classifyTool("AskUserQuestion", input) });
        this.cards.registerHarnessPermission(
          session,
          event.requestId,
          "AskUserQuestion",
          input,
          {},
          event.questions,
          event.parentToolUseId ?? MAIN_ACTOR,
        );
        return;
      }
      case "task-notification":
        // The only per-run completion signal there is. A synchronous subagent is
        // already quiesced by its spawner's result; this is what closes the
        // ASYNC ones, whose spawner answered in milliseconds and left the child
        // running. Without a tool_use to key on there is nothing to close.
        if (event.toolUseId) {
          session.activity.runEnd(event.toolUseId, base.ts, event.durationMs);
        }
        await this.emit(session, {
          ...base,
          kind: "task_status",
          taskId: event.taskId,
          toolUseId: event.toolUseId,
          status: event.status,
          summary: event.summary,
          totalTokens: event.totalTokens,
          toolUses: event.toolUses,
          durationMs: event.durationMs,
        });
        return;
      case "usage":
        this.meter.noteContext(session, event.contextTokens, event.contextWindow);
        return;
      case "notice":
        this.bus.publish({
          type: "notice",
          chatId: session.chatId,
          level: event.level,
          text: event.text,
        });
        await this.emit(session, { ...base, kind: "notice", level: event.level, text: event.text });
        return;
      case "guard-blocked": {
        if (event.continuation === "restart-turn") session.guardRecoveries.push(event);
        const text = `Blocked: ${event.reason}`;
        this.bus.publish({ type: "notice", chatId: session.chatId, level: "warn", text });
        await this.emit(session, { ...base, kind: "notice", level: "warn", text });
        return;
      }
      case "compacted": {
        const { type: _type, ...detail } = event;
        // Codex reports no sizes at all; the reading the compaction started
        // from is the host's own last one either way.
        if (detail.preTokens === undefined && session.lastContextTokens !== undefined) {
          detail.preTokens = session.lastContextTokens;
        }
        if (event.postTokens !== undefined) this.meter.noteContext(session, event.postTokens, undefined);
        await this.emit(session, {
          ...base,
          kind: "system",
          subtype: "compact",
          text: compactedText(detail),
          ...(Object.keys(detail).length ? { data: detail } : {}),
        });
        return;
      }
      case "turn-end":
        // Close the turn before the first await below. A Stop arriving while
        // the result row is being persisted is already too late to interrupt
        // this turn and must not suppress recovery in the next one.
        session.turnOpen = false;
        this.cards.abandonOrphanedCards(session);
        session.activity.turnEnd({ limit: !!event.limit }, base.ts);
        this.meter.noteContext(session, event.contextTokens, event.contextWindow);
        const explicitlyInterrupted = session.explicitInterruptPending;
        session.explicitInterruptPending = false;
        if (
          !explicitlyInterrupted &&
          !event.ok &&
          event.subtype === "interrupted" &&
          session.guardRecoveries.length > 0
        ) {
          const recoveries = session.guardRecoveries.splice(0);
          const guardTurnCost = this.usage.turnCost(session, event.costUsd);
          await this.emit(session, {
            ...base,
            kind: "result",
            subtype: "guard-recovered",
            isError: false,
            durationMs: event.durationMs,
            result: "Dispatch interrupted the provider to enforce a guard and automatically continued the task.",
            usage: event.usage,
            contextTokens: session.lastContextTokens,
            contextWindow: this.meter.displayWindow(session),
            costUsd: event.costUsd,
            turnCostUsd: guardTurnCost,
          });
          this.usage.bookTokens(session, base, event, guardTurnCost);
          session.turn += 1;
          session.turnOpen = true;
          session.activity.turnStart(base.ts);
          this.setStatus(session, "running", { state: "thinking", label: "recovering from guard" });
          const recoveryText = guardRecoveryInput(recoveries);
          // A whole turn of input nobody typed. Recorded for "show sent
          // context" — the result row above says THAT it recovered, this says
          // what the agent was told.
          await this.emit(session, {
            ...base,
            id: this.genId(),
            kind: "system",
            subtype: DISPATCH_INPUT_SUBTYPE,
            data: { label: "Guard recovery — continue the task", text: recoveryText },
          });
          session.harnessSession?.send({ text: recoveryText, priority: "now" });
          return;
        }
        // A different terminal outcome must not let an old guard marker recover
        // an unrelated later turn.
        session.guardRecoveries.length = 0;
        // You pressed Stop. Every provider reports that as a failed turn —
        // Claude as `error_during_execution` with no message at all, which
        // surfaced as a red "Turn ended with an error" plus a chat stuck in
        // `failed` until you cleared it. Nothing went wrong: the turn ended
        // because you ended it, so say that and settle back to idle.
        const stopped = explicitlyInterrupted && !event.ok;
        const ok = event.ok || stopped;
        const endTurnCost = this.usage.turnCost(session, event.costUsd);
        await this.emit(session, {
          ...base,
          kind: "result",
          subtype: stopped ? "interrupted" : event.subtype,
          isError: !ok,
          numTurns: event.numTurns,
          durationMs: event.durationMs,
          result: stopped ? undefined : event.result,
          usage: event.usage,
          contextTokens: session.lastContextTokens,
          contextWindow: this.meter.displayWindow(session),
          costUsd: event.costUsd,
          turnCostUsd: endTurnCost,
        });
        this.usage.bookTokens(session, base, event, endTurnCost);
        session.turn += 1;
        if (!ok) this.onTurnError?.(session.chatId, event.result ?? event.limit?.reason, event.limit);
        // `event.ok`, not `ok`: a stopped turn counts as settled for status, but
        // Stop must not be what kicks off an auto-compact turn.
        await this.compactIfPastThreshold(session, event.ok);
        // Paused: settle and park rather than chaining a fresh turn. See
        // `holdsForPause`.
        const holdForPause = this.slots.holdsForPause(session, session.harnessSession?.pending() ?? 0);
        if (!holdForPause && ((session.harnessSession?.pending() ?? 0) > 0 || session.outbox.length > 0)) {
          session.turnOpen = true;
          this.setStatus(session, "running", { state: "thinking" });
          this.flushOutbox(session);
        } else if (!ok) {
          this.onTurnFailed(session);
        } else {
          this.onTurnEnd(session, { stopped });
        }
        if (holdForPause) this.parkForPause(session);
        return;
    }
  }

  /* ----------------------------------------------- cards and approvals */

  /** Answer a permission request. See {@link OpenCards}. */
  resolvePermission(...args: Parameters<OpenCards["resolvePermission"]>): boolean {
    return this.cards.resolvePermission(...args);
  }

  /** Why `actor` may not answer this open card, or undefined when it may. */
  answerRefusal(...args: Parameters<OpenCards["answerRefusal"]>): string | undefined {
    return this.cards.answerRefusal(...args);
  }

  /** Answer a question card. `actor` is who is answering, for the cards only the owner may approve. */
  answerQuestion(...args: Parameters<OpenCards["answerQuestion"]>): boolean {
    return this.cards.answerQuestion(...args);
  }

  /** Reset a manager ask_user inactivity timeout after a card interaction. */
  touchQuestion(chatId: string, requestId: string): boolean {
    return this.cards.touchQuestion(chatId, requestId);
  }

  /** Decline a question card without answering it. */
  declineQuestion(requestId: string, message?: string): boolean {
    return this.cards.declineQuestion(requestId, message);
  }

  /** Every open card across all live sessions, for a client that (re)connects. */
  pendingPermissionSnapshot(): PermissionRequest[] {
    return this.cards.pendingPermissionSnapshot();
  }

  /** `ask_user`. See {@link CardRequests}. */
  askUser(...args: Parameters<CardRequests["askUser"]>): Promise<ManagerAskResult> {
    return this.requests.askUser(...args);
  }

  /** `request_human_review`: put a change in front of the human for a verdict. */
  requestHumanReview(...args: Parameters<CardRequests["requestHumanReview"]>): Promise<ManagerHumanReviewResult> {
    return this.requests.requestHumanReview(...args);
  }

  /** `request_browser_takeover`: ask the human to drive the agent's browser for a moment. */
  requestBrowserTakeover(...args: Parameters<CardRequests["requestBrowserTakeover"]>): Promise<ManagerBrowserTakeoverResult> {
    return this.requests.requestBrowserTakeover(...args);
  }

  /** Put a yes-or-no in front of the human on a live session's behalf, and wait. No session is a no. */
  requestApproval(...args: Parameters<CardRequests["requestApproval"]>): Promise<{ approved: boolean; message?: string }> {
    return this.requests.requestApproval(...args);
  }

  /** Whether a `spawn_chat` needs the human, and their answer if it does. */
  consentToSpawn(chatId: string, request: SpawnChatRequest, target: SpawnChatTarget): Promise<SpawnChatConsent> {
    return this.requests.consentToSpawn(chatId, request, target);
  }

  /** Whether a `spawn_chat` may file another row under the calling chat. */
  checkSpawnNesting(chatId: string, request: SpawnChatRequest, target: SpawnChatTarget): Promise<SpawnNestingVerdict> {
    return this.requests.checkSpawnNesting(chatId, request, target);
  }

  /** A plugin's approval request, which only the owner can answer. See {@link PluginApprovals}. */
  requestPluginApproval(...args: Parameters<PluginApprovals["requestPluginApproval"]>): Promise<{ decision: PluginApprovalDecision; by?: string; at: number }> {
    return this.approvals.requestPluginApproval(...args);
  }

  /** Whether `requestId` names an open plugin approval card. */
  isPluginApproval(requestId: string): boolean {
    return this.approvals.isPluginApproval(requestId);
  }

  /** The one way a plugin approval is answered. */
  answerPluginApproval(...args: Parameters<PluginApprovals["answerPluginApproval"]>): { ok: true } | { ok: false; message: string } {
    return this.approvals.answerPluginApproval(...args);
  }

  /** Withdraw every open approval a plugin raised. Returns how many. */
  cancelPluginApprovals(pluginId: string): number {
    return this.approvals.cancelPluginApprovals(pluginId);
  }

  /* --------------------------------------- secrets and MCP definitions */

  /** Projects that have a live session right now. */
  liveProjectIds(): string[] {
    return this.mcpRefresh.liveProjectIds();
  }

  /** Swap fresh definitions of the named servers into every live chat of a project. See {@link McpRefresh}. */
  refreshMcpServers(
    projectId: string,
    serverNames: string[],
  ): Promise<{ refreshed: string[]; nextSession: string[] }> {
    return this.mcpRefresh.refreshMcpServers(projectId, serverNames);
  }

  private askSshKey(...args: Parameters<SecretCards["askSshKey"]>): ReturnType<SecretCards["askSshKey"]> {
    return this.secretCards.askSshKey(...args);
  }

  /** `secret_request`: ask the human for a secret on a card. See {@link SecretCards}. */
  requestSecret(
    chatId: string,
    input: { name: string; scope: SecretScope; why: string },
    signal?: AbortSignal,
  ): Promise<ManagerSecretRequestResult> {
    return this.secretCards.requestSecret(chatId, input, signal);
  }

  /** `secret_delete`: confirm on a card, delete, refresh what referenced it. */
  deleteSecret(chatId: string, input: { name: string; scope: SecretScope }): Promise<ManagerSecretDeleteResult> {
    return this.secretCards.deleteSecret(chatId, input);
  }

  /** `secret_list`: names, scopes and consumers for this chat's project. */
  listSecrets(chatId: string): Promise<Awaited<ReturnType<ManagerMcpSecrets["list"]>>> {
    return this.secretCards.listSecrets(chatId);
  }

  /* --------------------------------------------------- guard exemptions */

  /** This chat's live guard exemptions, as a copy. See {@link ToolGuards}. */
  listExemptions(chatId: string): WorkflowExemption[] {
    return this.guards.listExemptions(chatId);
  }

  /** Ask the human to lift a workflow guard for ONE chat, and record the grant if they say yes. */
  requestExemption(
    chatId: string,
    input: { scope: WorkflowExemptionScope; command?: string; reason: string },
  ): Promise<
    { granted: true; exemption: WorkflowExemption } | { granted: false; message?: string }
  > {
    return this.guards.requestExemption(chatId, input);
  }

  /** Drop a grant early — the header chip's revoke. False when it's already gone. */
  revokeExemption(chatId: string, exemptionId: string): boolean {
    return this.guards.revokeExemption(chatId, exemptionId);
  }

  /* ----------------------------------------------------- state helpers */

  private setStatus(session: LiveSession, status: ChatStatus, activity?: AgentActivity): void {
    const changed = session.status !== status;
    session.status = status;
    // Stamped on the TRANSITION into a resting state, not on every write of one,
    // so a chat that keeps re-reporting the same status doesn't keep pushing its
    // own deadline out and never get swept.
    //
    // `failed` counts as resting. `onTurnFailed` only sets the status — it never
    // clears `started`, `query` or `harnessSession` — so a chat whose last turn
    // died on a usage limit or a transport error keeps its whole tree, and is
    // the case the sweep most wants: nobody is coming back to it tonight.
    // `waiting` is deliberately NOT here — stopping it would discard a live
    // permission prompt somebody is about to answer.
    if (RETIRABLE_STATUS.has(status)) session.idleSince ??= this.now();
    else session.idleSince = undefined;
    if (changed) {
      // Serialize with transcript writes so rapid running -> waiting -> idle
      // transitions always land in order. Status writes preserve updatedAt:
      // changing a dot color is not new conversational activity.
      session.writeChain = session.writeChain
        .catch(() => {})
        .then(async () => {
          try {
            await this.store.patchChat(session.chatId, { status });
          } catch (err) {
            this.bus.publish({
              type: "error",
              chatId: session.chatId,
              message: "failed to persist chat status",
              detail: err instanceof Error ? err.message : String(err),
            });
          }
        });
    }
    this.bus.publish({
      type: "chat-status",
      chatId: session.chatId,
      status,
      activity,
      queued: this.queuedCount(session),
      pending: session.pendingSends.length || undefined,
      prSettled: session.prWatchSettled || undefined,
    });
    this.publishScheduler();
    // A slot may have just freed WITHOUT a turn ending: the chat blocked on a
    // human, a peer or the network, and {@link SlotRules.holdsSlot} stopped counting it.
    // Every `pump` call elsewhere hangs off turn settlement, so none of them
    // fires for that — a queued chat could sit behind six chats waiting on CI
    // indefinitely. Every occupancy change passes through here (a tool start
    // sets the status, and so does a permission prompt), which makes this the
    // one place that sees all of them.
    //
    // Tested on the state this leaves behind, NOT on a before/after comparison
    // around this method: the tracker is already updated by the time we are
    // called (`toolStart` runs before the `setStatus` it derives its status
    // from), so "was holding, now isn't" reads false for the very transitions
    // this exists to catch.
    //
    // `isTurnLive` is what keeps it from spinning. A chat re-queued by
    // `withinOverallContextBudget` is un-occupied too, but it is also back in
    // the queue — pumping on it would hand it straight back to `startTurn`,
    // which re-checks the same unchanged budget and re-queues it, forever. A
    // queued chat is not turn-live, so it never reaches here; it waits for a
    // settling turn to retry it, exactly as it did before.
    //
    // Cheap by construction: `pump` returns immediately when nothing is queued,
    // which is the overwhelmingly common case.
    // The reservation a granted resume carried is spent the moment the tracker
    // sees work again, and void once the turn is over.
    if (session.slotReserved && (session.activity.occupied || !this.slots.isTurnLive(session))) {
      session.slotReserved = false;
    }
    // A loan ends with the slot: a chat that blocks or finishes gives it back,
    // and if it resumes later it is admitted afresh — on a free slot or a new loan.
    if (session.onLentSlot && !this.slots.holdsSlot(session)) session.onLentSlot = false;
    if (this.slots.isTurnLive(session) && !session.activity.occupied) this.pump();
  }

  /**
   * Send whatever was parked behind the turn that just settled.
   *
   * Drained before the first send rather than iterated in place: each `sendMessage`
   * awaits, and the second one lands while the first has already re-opened the
   * turn — so a queue still holding the rest would park them again and they would
   * only leave on the turn after that. Draining first makes the whole batch join
   * one turn, in the order it was typed.
   *
   * Fire-and-forget on purpose: every caller is a synchronous settle handler, and
   * a send that throws must not take the turn's teardown down with it.
   */
  private flushPendingSends(session: LiveSession): void {
    if (!session.pendingSends.length) return;
    const batch = session.pendingSends.splice(0);
    session.flushingSends = (session.flushingSends ?? 0) + 1;
    void (async () => {
      try {
        for (const held of batch) {
          try {
            await this.sendMessage(session.chatId, held.text, held.opts);
          } catch (err) {
            this.bus.publish({
              type: "error",
              chatId: session.chatId,
              message: "a queued message could not be sent",
              detail: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } finally {
        session.flushingSends = Math.max(0, (session.flushingSends ?? 1) - 1);
      }
    })();
  }

  /**
   * Throw away parked sends, because the session they were parked on is gone.
   *
   * A notice rather than a silent drop: the composer cleared the box the moment
   * the message was accepted, so the text only exists here — the human has to be
   * told it never went, or they will believe the agent read it.
   */
  private dropPendingSends(session: LiveSession): void {
    const n = session.pendingSends.length;
    if (!n) return;
    session.pendingSends.length = 0;
    this.bus.publish({
      type: "notice",
      chatId: session.chatId,
      level: "warn",
      text: `The session ended before ${n === 1 ? "a queued message" : `${n} queued messages`} could be sent.`,
    });
  }

  /** Steering messages submitted but not yet consumed by the runtime (outbox + its input). */
  private queuedCount(session: LiveSession): number {
    return session.outbox.length + (session.harnessSession?.pending() ?? 0);
  }

  private onTurnEnd(session: LiveSession, opts: { stopped?: boolean } = {}): void {
    this.dequeue(session.chatId, "resume");
    // Stop can arrive while the terminal row is still being persisted but after
    // turn-end already sampled the marker. Settlement is the final backstop that
    // keeps that late, provider-no-op Stop from leaking into the next turn.
    session.explicitInterruptPending = false;
    session.turnOpen = false;
    this.setStatus(session, "idle", { state: "idle" });
    const id = `att-idle-${session.chatId}-${this.genId()}`;
    session.idleAttentionId = id;
    this.bus.publish({
      type: "attention-add",
      item: {
        id,
        chatId: session.chatId,
        kind: "idle",
        // The attention list and the transcript's terminal row are two views of
        // the same turn, so they must not disagree about whether it finished.
        summary: opts.stopped
          ? "Stopped — awaiting your input"
          : "Turn complete — awaiting your input",
        projectId: session.projectId || undefined,
        createdAt: this.now(),
      },
    });
    this.pump();
    // Last, not first: the send resolves the idle attention item this just added,
    // and doing it the other way round leaves "Turn complete — awaiting your
    // input" sitting in the list above a chat that is already running again.
    this.flushPendingSends(session);
    this.drainPendingPolicyRestart(session);
  }

  /** A turn failed but its reusable runtime session is still available. */
  private onTurnFailed(session: LiveSession): void {
    this.dequeue(session.chatId, "resume");
    session.explicitInterruptPending = false;
    session.turnOpen = false;
    this.setStatus(session, "failed", { state: "idle" });
    this.pump();
    // Flushed on failure too. The runtime survives a failed turn, so the message
    // can still be sent — and a usage limit or a transport blip is exactly when
    // the human's "do this next" is worth the most, not something to discard.
    this.flushPendingSends(session);
    this.drainPendingPolicyRestart(session);
  }

  /**
   * Retire a runtime whose tool catalogue a mode switch left stale.
   *
   * `setMode` cannot do this itself: `chat_set_mode` is a tool the agent can
   * call on its own chat, so `stop()` would wait on the run loop that is
   * waiting on the tool handler. It records the debt instead and this pays it
   * once the turn has settled.
   *
   * Re-checks everything rather than trusting the flag. `flushPendingSends`
   * runs first and may already have started the next turn, in which case the
   * debt stands and the turn after this one pays it — a stale catalogue costs
   * a refusal the model could have been spared, never a tool it should not
   * have had, so waiting is cheap and interrupting is not.
   */
  private drainPendingPolicyRestart(session: LiveSession): void {
    if (!session.pendingPolicyRestart) return;
    if (!session.started || session.stopping) return;
    if (session.turnOpen || ACTIVE_STATUSES.has(session.status)) return;
    session.pendingPolicyRestart = false;
    session.switching = true;
    void this.stop(session.chatId).catch((err: unknown) => {
      // The transcript is resumed on the next send either way, so a failed
      // teardown costs the catalogue refresh and nothing else.
      log.warn("policy restart stop failed", { chatId: session.chatId, err });
      session.switching = false;
    });
  }

  private onDone(session: LiveSession): void {
    // Idempotent: a session that already settled must not emit a second "done".
    if (!session.started && !session.harnessSession && !session.stopping) return;
    log.info("session ended", { chatId: session.chatId, ...(session.stopping ? { stopped: true } : {}) });
    session.started = false;
    session.harnessSession = undefined;
    session.toolTurn.clear();
    session.guardRecoveries.length = 0;
    session.explicitInterruptPending = false;
    session.turnOpen = false;
    // The runtime is gone, so the catalogue it owed a refresh on is gone too.
    session.pendingPolicyRestart = false;
    session.managerGrant?.revoke();
    session.managerGrant = undefined;
    session.stopping = false;
    cleanupSkills(session);
    this.resolveIdleAttention(session);
    // The runtime is gone, so there is no settling turn left to flush behind.
    this.dropPendingSends(session);
    if (session.switching) {
      session.switching = false;
      this.setStatus(session, "idle", { state: "idle" });
      this.dequeue(session.chatId);
      this.pump();
      return;
    }
    this.setStatus(session, "done", { state: "idle" });
    this.bus.publish({
      type: "attention-add",
      item: {
        id: `att-done-${session.chatId}-${this.genId()}`,
        chatId: session.chatId,
        kind: "done",
        summary: "Session ended",
        projectId: session.projectId || undefined,
        createdAt: this.now(),
      },
    });
    this.dequeue(session.chatId);
    this.pump();
  }

  private onError(session: LiveSession, err: unknown): void {
    // Even a deliberate stop's error is worth a line, at the level that says it was expected.
    if (session.stopping) log.debug("session ended with an error while stopping", { chatId: session.chatId, err });
    else log.error("session error", { chatId: session.chatId, err });
    session.started = false;
    session.harnessSession = undefined;
    session.toolTurn.clear();
    session.guardRecoveries.length = 0;
    session.explicitInterruptPending = false;
    session.turnOpen = false;
    // The runtime is gone, so the catalogue it owed a refresh on is gone too.
    session.pendingPolicyRestart = false;
    session.managerGrant?.revoke();
    session.managerGrant = undefined;
    // A crash after a completed turn leaves a live "Turn complete" item; clear it.
    this.resolveIdleAttention(session);
    this.cards.drainPendingPermissions(session, "Session ended.");
    this.dropPendingSends(session);

    if (session.stopping) {
      // Deliberate stop/fork abort — settle as a clean done (which cleans skills).
      this.onDone(session);
      return;
    }
    cleanupSkills(session);
    this.setStatus(session, "error");
    // The adapter has already stapled its runtime's stderr onto a crash (see
    // the Claude adapter's `fail()`), so the message is the whole account.
    const message = err instanceof Error ? err.message : String(err);
    this.bus.publish({
      type: "error",
      chatId: session.chatId,
      message,
      ...(err instanceof ProviderUnavailableError ? { code: err.code } : {}),
    });
    void this.emit(session, {
      kind: "notice",
      id: this.genId(),
      chatId: session.chatId,
      ts: this.now(),
      level: "error",
      text: `Session error: ${message}`,
    });
    this.dequeue(session.chatId);
    this.pump();
  }

  private resolveIdleAttention(session: LiveSession): void {
    if (!session.idleAttentionId) return;
    this.bus.publish({
      type: "attention-resolve",
      id: session.idleAttentionId,
      chatId: session.chatId,
    });
    session.idleAttentionId = undefined;
  }

  /** Await a consume loop to unwind, capped by `timeoutMs` (never rejects). */
  private async awaitLoop(loop: Promise<void> | undefined, timeoutMs: number): Promise<void> {
    if (!loop) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((r) => {
      timer = setTimeout(r, timeoutMs);
    });
    try {
      await Promise.race([loop.catch(() => {}), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private applyEffort(session: LiveSession, effort: Effort): void {
    session.effort = effort;
    // Pushed from this one place: a per-message effort used to stop at
    // `session.effort` here, so it only reached the runtime when the session
    // was next rebuilt.
    void session.harnessSession?.setEffort(effort).catch((err: unknown) => {
      this.bus.publish({
        type: "error",
        chatId: session.chatId,
        message: "setEffort failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /**
   * The effort to stamp on a row from this thread when the runtime reported
   * none: what we configured for it — the agent's own pin for the main loop,
   * the chat's level for a subagent (which inherits it unless its definition
   * says otherwise). What the runtime actually applied rides on the event.
   */
  private threadEffort(session: LiveSession, parentToolUseId: string | null): Effort {
    return parentToolUseId === null ? session.agentEffort ?? session.effort : session.effort;
  }

  /* ---------------------------------------------------------- options */

  /** The permission mode `modeId` resolves to — authored modes first, then built-ins. */
  permissionModeOf(modeId: string, projectId?: string): Promise<PermissionMode> {
    return this.posture.resolvePermissionMode(modeId, projectId);
  }

  /** The project owning a chat (for the run_subapp MCP binding). Null on any miss. */
  private async projectForChat(chatId: string): Promise<Project | null> {
    const chat = await this.store.chatOrNull(chatId);
    if (!chat) return null;
    return this.store.projectOrNull(chat.projectId);
  }

  /**
   * Build Dispatch's tool servers from an explicit context and record both on
   * the session for {@link startHarnessSession}. They are plain MCP-SDK
   * `McpServer`s every provider shares; an adapter that needs another shape
   * (Claude's in-process config, an HTTP URL) wraps them itself.
   */
  private mountManagerMcp(session: LiveSession, context: ManagerMcpContext): void {
    session.managerMcp = { context, servers: createManagerMcpServers(context) };
  }

  /** What the builders in `./broker/` assemble a session from. */
  private services(): SessionServices {
    return {
      store: this.store,
      terminals: this.terminals,
      terminalBackends: this.terminalBackends,
      mcpPlacement: this.mcpPlacement,
      memory: this.memory,
      memoryHistory: this.memoryHistory,
      secrets: this.secrets,
      sshKeys: this.sshKeys,
      issues: this.issues,
      artifacts: this.artifacts,
      authored: this.authored,
      houseRules: this.houseRules,
      github: this.github,
      runner: this.runner,
      worktrees: this.worktrees,
      projectConfig: this.projectConfig,
      harnesses: this.harnesses,
      inspect: this.inspect,
      createProject: this.createProject,
      pluginTools: this.pluginTools,
    };
  }

  private async buildOptions(session: LiveSession): Promise<SessionSetup> {
    await this.posture.refreshInheritedPosture(session);
    const permissionMode = await this.posture.resolvePermissionMode(session.modeId, session.projectId);
    const project =
      session.project ??
      (session.projectId
        ? await this.store.projectOrNull(session.projectId)
        : null);
    const cwd = session.worktreeCwd ?? project?.repoPath;
    const dirs = sessionDirs(this.store, session, project);

    // The login account. Resolved per build, not snapshotted at creation, so an
    // edited config dir applies from the next session start.
    const accountSettings = await this.store.settingsOrNull();
    // No provider, no account. `startQuery` refuses such a session before it is
    // built; this keeps a stray build from inventing one.
    session.account = session.harnessKind
      ? accountOf(
          chatSubscription(accountSettings, {
            harness: session.harnessKind,
            subscriptionId: session.subscriptionId,
          }),
        )
      : undefined;
    // The model the human pinned, else the one the runtime last reported. The
    // pin is kept apart from `session.model`, which mirrors what the runtime
    // REPORTS and would feed a "[1m]" display id back in as a request.
    const model = session.modelOverride ?? session.model;

    const appSettings = await this.store.settingsOrNull();
    const ac = appSettings?.autoCompact;

    // Config-sourced agents/modes (the `.dispatch/` source of truth) win
    // over `.data`-defined ones on id collision.
    const mode = await this.posture.resolveMode(session.modeId, session.projectId);
    const agent = session.agentId ? await this.posture.resolveAgent(session.agentId) : null;

    // The mode's tool gating, applied two ways — see `LiveSession.deniedTools`:
    // handed to the runtime to thin its catalogue, and enforced by the guard.
    this.posture.stampModeGate(session, mode);

    // The workflow contract — how change ships in THIS project. Resolved BEFORE
    // the tools directive because it decides one of the session's capabilities:
    // `approve_pr` exists only where the project opted into auto-merge, so the
    // directive can't be written until we know. Also feeds `session.workflow` for
    // the permission guard below, so the rules the agent reads and the rules
    // enforced on it come from one object.
    const wfCtx = await inspectCwd(cwd);
    const workflow = resolveWorkflow(project);
    session.workflow = workflow;
    session.trunk = project?.defaultBranch ?? "main";
    session.branch = wfCtx.branch;
    session.inWorktree = Boolean(session.worktreeCwd) || wfCtx.linked;
    const canApprovePr = Boolean(this.github) && workflow.autoMerge === "on-green";
    // The reviewer identity, resolved ONCE: the tools directive below has to say
    // whether `post_review` exists, and the MCP binding further down needs the
    // token. Two resolutions would be two chances to disagree about who this
    // session reviews as.
    const reviewer = this.github
      ? await this.resolveReviewer?.(session.projectId).catch(log.fallback(null, "review policy could not be read", { projectId: session.projectId }))
      : null;
    // `create_pr` exists wherever change ships through a PR — the same condition
    // the guard uses to refuse a raw `gh pr create`, so a refusal always has a
    // sanctioned path to name.
    const canCreatePr = Boolean(this.github) && workflow.requirePr;

    const services = this.services();
    const recordUse: RecordUse = (row) => this.usage.recordUse(session, row);
    const prompt = new PromptBlocks();
    await addStandingBlocks(prompt, {
      session,
      workflow,
      checkout: { trunk: session.trunk, branch: session.branch, inWorktree: session.inWorktree },
      mode,
      canCreatePr,
      services,
      recordUse,
    });

    // An agent pins model/effort the same way: unset ⇒ inherit the chat's. Held
    // on the session too, because it is the main loop's DECLARED effort until a
    // hook reports what the runtime actually applied.
    session.agentEffort = agent?.effort;
    const agentSpec: HarnessAgentSpec | undefined = agent
      ? {
          id: agent.id,
          description: agent.name || "Custom agent",
          prompt: agent.instructions,
          tools: agent.allowedTools,
          disallowedTools: agent.disallowedTools,
          model: agent.model,
          permissionMode: agent.permissionMode,
          effort: agent.effort ?? session.effort,
        }
      : undefined;
    const terminalChoices = await terminalChoicesFor(services, session);
    const mcp = await assembleMcpServers({
      session,
      project,
      cwd,
      model,
      settings: appSettings,
      ports: this.mcpPorts,
      plugins: this.plugins,
      services,
    });
    const placedNote = placedMcpNote(mcp.placed);
    if (placedNote) {
      prompt.add("mcp-location", "Where your MCP servers run", `# Where your MCP servers run

${placedNote}`);
    }
    // Where this project's manifest actually is, resolved ONCE for the two
    // bindings that write to it. Null when there is nowhere safe to write — a
    // `repo` pin with no usable checkout — in which case neither is bound rather
    // than either falling back to a path relative to the server's own cwd.
    const projectConfigPaths = project
      ? configPathsFor(project, this.store.projectConfigDir(project.id))
      : null;
    if (session.personaId) {
      if (!this.authored) throw new Error("Persona configuration is unavailable.");
      const persona = await resolvePersona(this.authored, session.personaId, projectConfigPaths?.configDir);
      prompt.add(
        "persona",
        `Persona — ${persona.name}`,
        `## Selected persona: ${persona.name}\n\n${persona.instructions}`,
      );
    }
    // Dispatch's own servers travel apart from the declared ones, in
    // `session.managerMcp`, so a config server that happens to share a name
    // can never clobber them. The `dispatch-` prefix on every category makes
    // that collision vanishingly unlikely rather than merely survivable: bare
    // `github` would have silently shadowed the GitHub MCP server a project
    // had every right to configure.
    this.mountManagerMcp(
      session,
      buildManagerContext({
        session,
        project,
        cwd,
        dirs,
        workflow,
        reviewer,
        canApprovePr,
        canCreatePr,
        mcp,
        terminalChoices,
        projectConfigPaths,
        services,
        bus: this.bus,
        broker: this,
        own: {
          recordUse,
          askSshKey: (payload, question, signal) =>
            this.askSshKey(session.chatId, payload, question, signal),
          projectForChat: (chatId) => this.projectForChat(chatId),
          forwardedPorts: (chatId) => this.forwardedPorts(chatId),
          ensureRegistered: (chatId) => this.ensureRegistered(chatId),
        },
        now: this.now,
      }),
    );
    const configuredNames = leadWithToolMap(prompt, {
      session,
      project,
      mcp,
      canPreviewBrowser: Boolean(this.browserPreviewStatus),
      services,
    });
    addCompactFocus(prompt, ac?.instructions);
    const sentSkills = await exposeSkills({ session, cwd, services });
    // The agent's prompt is sent as the main thread's definition rather than in
    // the append, but it is just as much Dispatch-authored context.
    if (agent?.instructions) {
      prompt.disclose("agent", `Agent — ${agent.name || agent.id}`, agent.instructions);
    }
    session.pendingSentContext = {
      sections: prompt.sections,
      mcpServers: sentMcpServers(mcp, configuredNames, Object.keys(session.managerMcp?.servers ?? {})),
      skills: sentSkills,
    };
    return {
      cwd,
      permissionMode,
      append: prompt.text(),
      agent: agentSpec,
      mcpServers: mcp.externalMcp,
    };
  }

  /* ------------------------------------------------------ persistence */

  private emit(session: LiveSession, msg: ChatMessage): Promise<void> {
    // Stamp the producing provider here, once, rather than at each of the ~20
    // call sites: every row this session writes belongs to the harness it ran.
    // Without it the transcript reads the CURRENT `chat.harness` for its sender
    // labels and retroactively re-attributes a switched-away-from agent's turns.
    const row: ChatMessage = { ...msg, harness: msg.harness ?? session.harnessKind };
    session.writeChain = session.writeChain
      .catch(() => {})
      .then(async () => {
        try {
          const saved = await this.store.appendMessage(row);
          this.bus.publish({ type: "chat-message", chatId: saved.chatId, message: saved });
        } catch (err) {
          this.bus.publish({
            type: "error",
            chatId: session.chatId,
            message: "failed to persist message",
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      });
    return session.writeChain;
  }

  private async patchChat(chatId: string, patch: Partial<Chat>): Promise<void> {
    try {
      const saved = await this.store.patchChat(chatId, { ...patch, updatedAt: this.now() });
      if (!saved) return;
      this.bus.publish({ type: "chat-update", chat: saved });
    } catch (err) {
      this.bus.publish({
        type: "error",
        chatId,
        message: "failed to update chat",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /* ---------------------------------------------------------- helpers */

  private mustGet(chatId: string): LiveSession {
    const session = this.sessions.get(chatId);
    if (!session) throw new Error(`No live session for chat ${chatId}`);
    return session;
  }

  /**
   * Register a stored chat with the broker without starting it — the same
   * dance the chat routes do before `setMode`/`setPersona`, so a posture write
   * from one chat can reach a DORMANT target (one nobody has opened since the
   * server came up) instead of failing on `mustGet`. Registration is not a
   * launch: nothing runs until a message arrives.
   */
  private async ensureRegistered(chatId: string): Promise<void> {
    if (this.sessions.has(chatId)) return;
    const chat = await this.store.getChat(chatId);
    if (!chat) throw new Error(`No chat "${chatId}" exists. Find the right id with chat_find.`);
    const project = await this.store.projectOrNull(chat.projectId);
    const cwd = chat.worktrees[0];
    if (chat.sessionId) this.resume(chat, project, cwd);
    else this.create(chat, project, cwd);
  }

  private view(s: LiveSession): SessionView {
    return {
      chatId: s.chatId,
      projectId: s.projectId,
      status: s.status,
      modeId: s.modeId,
      effort: s.effort,
      agentId: s.agentId,
      personaId: s.personaId,
      sessionId: s.sessionId, model: s.modelOverride ?? s.model,
      started: s.started,
      pendingPermissionIds: this.cards.openIds(s),
    };
  }
}

