/**
 * manager-mcp — Dispatch's own MCP tools, for every provider.
 *
 * ONE factory, a server per category. The tools live in the family modules
 * beside this file, one `create*Tools(ctx)` each, and share their helpers through
 * tool-kit.ts. `createManagerTools` assembles the families;
 * {@link createManagerMcpServers} partitions that output by
 * {@link ManagerCategory} into one MCP-SDK `McpServer` per
 * category. Registered on EVERY live session (see `SessionBroker.buildOptions`),
 * so the tools appear to the agent as `mcp__dispatch-<category>__<tool>` —
 * `mcp__dispatch-session__wait`, `mcp__dispatch-github__create_pr`.
 * The registry is `@dispatch/shared`'s manager-tools.ts.
 *
 * The tools let a chat pace ITSELF against the manager's own state:
 *
 *   - `mcp__dispatch-session__wait({ seconds, reason? })` — sleep for up to
 *     {@link WAIT_CAP_SECONDS}. While parked it publishes a `chat-status`
 *     "waiting Ns: <reason>" activity so the UI shows the self-imposed pause
 *     (reusing the working/typing header mechanism).
 *   - `mcp__dispatch-chat__wait_for_chat({ chatId, timeoutSeconds? })` — block until
 *     ANOTHER chat's broker state reaches a terminal state (idle/done/error),
 *     or the timeout fires. Returns the final state. An unknown chatId yields an
 *     informative (error-flagged) result rather than throwing.
 *   - `mcp__dispatch-github__watch_pr({ number, repo?, timeoutSeconds? })` — watch a
 *     GitHub PR (via {@link ManagerMcpGitHub}, reusing GitHubService's `gh`) and
 *     RETURN THE INSTANT it needs attention: a CI check fails, a new review
 *     thread/comment appears, or it merges/closes. Per-session dedup state means
 *     each new signal is reported exactly once, so an agent calling it in a loop
 *     (fix → watch again) never misses a later round of review comments and never
 *     hand-rolls a `gh pr view` / `gh pr checks` sleep loop or a background watcher.
 *   - `mcp__dispatch-github__create_pr({ title?, body?, base?, draft?, cwd? })` — OPEN the PR
 *     (via {@link ManagerMcpPrCreate}): push with upstream, create, request the
 *     reviewers the project's `workflow.pr.reviewers` declares, write a `PRRef`
 *     onto this chat, and arm the review watcher. Offered whenever the workflow
 *     has `requirePr`, which is the same condition under which the trunk guard
 *     REFUSES a raw `gh pr create` — the two are deliberately symmetric with the
 *     long-standing `gh pr merge` → `approve_pr` pair. Its refusals (on the
 *     trunk, no commits, dirty tree, `hold`) each name an override argument.
 *   - `mcp__dispatch-github__approve_pr({ number, repo?, method?, note? })` — approve and
 *     MERGE a PR (via {@link ManagerMcpPrApproval}), but only after re-reading its
 *     state/checks/threads/labels and finding nothing blocking ({@link prLandingBlockers}).
 *     Offered ONLY when the project's workflow sets `autoMerge: "on-green"`, which
 *     is what makes "the agent lands its own work" a per-project decision rather
 *     than something every session can do. A raw `gh pr merge` stays denied. Its
 *     `allowNoChecks`/`allowNoReview` escape hatches don't grant themselves: a
 *     load-bearing one goes to the human as a permission card and waits
 *     ({@link ManagerMcpPrApproval.confirmOverride}).
 *   - `mcp__dispatch-confirm__request_exemption({ guard, reason, command? })` — ASK the human
 *     to lift ONE command guard for THIS CHAT (see {@link ManagerMcpExemptions}).
 *     The escape hatch for the 2026-08-17 shape of failure: the sanctioned path a
 *     guard redirects to breaks, the guard goes on (correctly) refusing the raw
 *     command, and the chat is stranded with the only exits being a permanent
 *     project-config edit or a server restart. It grants nothing itself — the
 *     human picks whether the grant covers one command or the rest of the chat,
 *     a refusal is final, and the grant dies with the live session. Offered only
 *     where the guard is actually enforcing.
 *   - `mcp__dispatch-confirm__request_human_review({ title, summary, screenshots?, previewUrl?,
 *     prUrl? })` — put a change in front of the human with its evidence and wait for a
 *     verdict: approve, keep iterating, or stop work, each with an optional comment.
 *     Rides the question channel, so it is the same Attention entry and teardown as
 *     `ask_user`; the summary is capped because the human skims it.
 *   - `mcp__dispatch-chat__spawn_chat({ prompt, projectId?, … })` — start ANOTHER chat
 *     (via {@link ManagerMcpChats}), but only after the human says yes. The
 *     consent rides the broker's ordinary permission channel, so the request
 *     lands as the same card + Attention Queue entry as any tool prompt rather
 *     than as a surface nobody watches. The tool deliberately has NO bypass
 *     argument: only the human's own `spawnChat.autoApprove` setting (global, or
 *     a project's manifest) can skip the prompt, because a gate an agent can
 *     argue its way past is not a gate. A decline comes back as a plain,
 *     non-error result telling it not to retry — a denial is an answer. Because
 *     the tool gates itself, the broker treats it as SELF-GATED and does not
 *     prompt for it at the `canUseTool` layer too (one decision, one prompt) —
 *     which also means the gate holds under `bypassPermissions`, where
 *     `canUseTool` is never consulted.
 *
 * Every handler awaits a REAL promise (a `setTimeout`, a poll `setInterval`,
 * and/or a `chat-status` bus subscription) and unwinds cleanly the instant the
 * owning session aborts
 * (stop/fork) — every timer + listener is cleared on the first settle. This is
 * the reusable in-process-MCP pattern the later Batch-6 features build on: a
 * per-session factory closed over `{ chatId, bus, broker, signal }`.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PluginToolsBinding } from "../../plugins/tools.js";
import * as z from "zod";
import {
  activityClass,
  WATCH_PR_DEFAULT_TIMEOUT_SECONDS,
  MANAGER_TOOL_CATEGORY,
  managerServerName,
  isToolAllowed,
  managerToolQualifiedName,
  type BrowserTakeoverPayload,
  type ManagerCategory,
  type ManagerToolName,
  type ChatStatus,
  type ContextUsage,
  MANAGER_TOOL_EXTERNAL,
} from "@dispatch/shared";
import { classifyActivity } from "../metrics-activity.js";
import { createChatTreeTools, type ManagerMcpChatTree } from "./chat-tree-tool.js";
import { createChatArchiveTools, type ManagerMcpChatArchive } from "./chat-archive-tool.js";
import { createAttentionTools, type ManagerMcpAttention } from "./attention-tools.js";
import { createArtifactTools, type ManagerMcpArtifacts } from "./artifact-tools.js";
import { createSshKeyTools, type ManagerMcpSsh } from "./ssh-key-tools.js";
import { SSH_TOOL_GATES, SSH_TOOL_WIRE_NAMES, sshToolsBound } from "./ssh-key-tool-names.js";
import type { ManagerMcpGitHub, ManagerMcpPrRegistry } from "./pr-tool-kit.js";
import { createPrCreateTools, type ManagerMcpPrCreate } from "./pr-create-tool.js";
import { createPrApproveTools, type ManagerMcpPrApproval } from "./pr-approve-tool.js";
import { createPrWatchTools } from "./pr-watch-tool.js";
import { createPrReviewTools } from "./pr-review-tools.js";
import { createSpawnChatTools, type ManagerMcpChats } from "./spawn-chat-tool.js";
import { createMessagingTools, type ManagerMcpMessaging } from "./messaging-tools.js";
import { createInspectTools, type ManagerMcpInspect } from "./inspect-tools.js";
import { createProjectCreateTools, type ManagerMcpProjects } from "./project-create-tool.js";
import {
  createConnectorTools,
  type ManagerMcpSummary,
  type ManagerMcpChatControl,
  type ManagerMcpPersonas,
  type ManagerMcpEvents,
} from "./connector-tools.js";
import { createMemoryTools, type ManagerMcpMemory } from "./memory-tools.js";
import { createAuthoringTools, type ManagerMcpAuthoring } from "./authoring-tools.js";
import { createModeTools } from "./mode-tools.js";
import { createScheduleTools, type ManagerMcpSchedules } from "./schedule-tools.js";
import { createResourceTools, type ManagerMcpResources } from "./resource-tools.js";
import { createWakeTools, type ManagerMcpWakes } from "./wake-tools.js";
import { laterToolsBound, LATER_TOOL_GATES, LATER_TOOL_WIRE_NAMES } from "./later-tool-names.js";
import {
  createMcpConfigTools,
  type ManagerMcpConfig,
  type ManagerMcpPrewarm,
} from "./mcp-config-tools.js";
import {
  createHumanTools,
  type ManagerAskQuestion,
  type ManagerAskResult,
  type ManagerHumanReviewRequest,
  type ManagerHumanReviewResult,
  type ManagerBrowserTakeoverResult,
  type ManagerMcpBrowserTakeover,
} from "./human-tools.js";
import { createExemptionTools, type ManagerMcpExemptions } from "./exemption-tool.js";
import { createSessionTools } from "./session-tools.js";
import {
  createWorkspaceTools,
  type ManagerMcpTerminals,
  type ManagerMcpWorktrees,
  type ManagerMcpRunner,
} from "./workspace-tools.js";
import { type ManagerToolDefinition, extraSignal, combinedSignal } from "./tool-kit.js";
import { createIssueTools, type ManagerMcpIssues } from "./issue-tools.js";
import { createSecretTools, type ManagerMcpSecrets } from "./secret-tools.js";
import type { EventBus } from "../../bus.js";
import type { ManagerMcpModes } from "./mode-editor.js";

// In shared so a provider plugin can size its own tool timeout past them.
import { ASK_USER_TIMEOUT_CAP_SECONDS, WAIT_CAP_SECONDS } from "@dispatch/shared";
import { logger } from "../../log.js";
export { ASK_USER_TIMEOUT_CAP_SECONDS, WAIT_CAP_SECONDS };

// Moved to the family modules; re-exported for the callers that already import them from here.
export type { ManagerToolDefinition, ManagerToolArgs } from "./tool-kit.js";
export type {
  ManagerSecretRequestResult,
  ManagerSecretDeleteResult,
  ManagerMcpSecrets,
} from "./secret-tools.js";
export {
  type ManagerAskQuestion,
  type ManagerAskResult,
  type ManagerHumanReviewRequest,
  type ManagerHumanReviewResult,
  type ManagerBrowserTakeoverResult,
  humanReviewQuestion,
  humanReviewVerdictText,
  browserTakeoverQuestion,
  browserTakeoverOutcomeText,
  pickTakeoverServer,
} from "./human-tools.js";
export {
  EXEMPTION_ANSWERS,
  exemptionConsentQuestion,
  readExemptionAnswer,
  type ManagerMcpExemptions,
} from "./exemption-tool.js";
export type { ManagerMcpMemory } from "./memory-tools.js";
export type { ManagerMcpAuthoring } from "./authoring-tools.js";
export type { ManagerMcpConfig } from "./mcp-config-tools.js";
export type {
  SpawnChatRequest,
  SpawnChatTarget,
  SpawnChatConsent,
  SpawnedChat,
  ManagerMcpChats,
} from "./spawn-chat-tool.js";
export type { ManagerMcpMessaging } from "./messaging-tools.js";
export { parseTimeBound } from "./inspect-tools.js";
export type { ProjectCreateInput, ManagerMcpProjects } from "./project-create-tool.js";
export type {
  PrPollResult,
  PrWatchSnapshot,
  CopilotQuotaFacts,
  ManagerMcpGitHub,
  ManagerMcpPrRegistry,
} from "./pr-tool-kit.js";
export {
  type PrCreateState,
  prCreateBlockers,
  type PrCreateResult,
  type ManagerMcpPrCreate,
} from "./pr-create-tool.js";
export {
  type PrReadiness,
  type PrLandingPolicy,
  type ManagerMcpPrApproval,
  type PrLandingBlocker,
  overrideConsentPrompt,
  prLandingBlockers,
} from "./pr-approve-tool.js";
export { REVIEW_ROUND_GRACE_MS, describeReviewAgent } from "./pr-review-agent.js";
export { NO_CHECKS_GRACE_MS, SETTLED_RED_REMIND_MS, REVIEW_QUEUE_GRACE_MS } from "./pr-watch.js";
export { PR_POLL_INTERVAL_MS } from "./pr-watch-tool.js";

/**
 * Default per-call `watch_pr` timeout (30 min); still capped at
 * {@link WATCH_PR_TIMEOUT_CAP_SECONDS}. Both live in shared because the card
 * draws a running watch's deadline from them. The agent re-calls after each returned batch, so the
 * effective watch is unbounded — this only bounds a single quiet poll window.
 */
export { WATCH_PR_DEFAULT_TIMEOUT_SECONDS };

/** The narrow broker surface the manager MCP needs (kept decoupled for tests). */
export interface ManagerMcpBroker {
  /** Is a live session registered for this chat? */
  has(chatId: string): boolean;
  /** Current broker state of a chat's session, if any. */
  getStatus(chatId: string): ChatStatus | undefined;
  /** Live context-window breakdown for a chat (null when not live / unsupported). */
  getContextUsage(chatId: string): Promise<ContextUsage | null>;
  /** Compact a chat's context in place, telling the summary what to keep. */
  compact(chatId: string, focus?: string): void | Promise<void>;
  /**
   * Flag that a `watch_pr` on this chat hit a terminal PR state (drives the green
   * "PR done" dot). Pass the PR so the state is stamped on the chat's ref and
   * survives a restart/reload, not just the life of this session.
   */
  markPrWatched(chatId: string, pr?: { number: number; state: "merged" | "closed" }): void;
  /**
   * Re-acquire a concurrency slot before a blocking tool's answer reaches the
   * model. A chat gives its slot up while blocked; without this it took none
   * back and the running set grew past the cap by one per block/unblock cycle.
   * Resolves at once when the chat still holds one. `human` marks a wait a
   * person ended, which the scheduler admits first.
   */
  acquireSlot(chatId: string, opts?: { human?: boolean; signal?: AbortSignal }): Promise<void>;
  /**
   * Declare (`on`) or clear what this chat is blocked on, so the scheduler can
   * admit that target ahead of unrelated work — a reviewer whose PR this chat
   * is watching, a peer it is waiting on.
   */
  noteWaitingOn(chatId: string, target: { chatId?: string; pr?: number }, on: boolean): void;
  /** Ask the human through Dispatch's radio / multi-select question card. */
  askUser(
    chatId: string,
    questions: ManagerAskQuestion[],
    timeoutSeconds?: number,
    signal?: AbortSignal,
  ): Promise<ManagerAskResult>;
  /** Raise a review card (screenshots, preview, verdict buttons) and wait for the verdict. */
  requestHumanReview(
    chatId: string,
    request: ManagerHumanReviewRequest,
    signal?: AbortSignal,
  ): Promise<ManagerHumanReviewResult>;
  /**
   * Raise a browser takeover card and wait for the human to hand the browser
   * back. Optional so a narrow test broker need not implement it; without it
   * the tool is not offered.
   */
  requestBrowserTakeover?(
    chatId: string,
    takeover: BrowserTakeoverPayload,
    signal?: AbortSignal,
  ): Promise<ManagerBrowserTakeoverResult>;
}

/** Per-session context the factory closes over. */
export interface ManagerMcpContext {
  /**
   * The chat this session drives (for the waiting status label). EMPTY for an
   * external context — the integration mount — which has no self chat; the
   * tools that would act on it are not offered there (see
   * {@link externalToolPolicy}), and the two that advertise a wait check for it.
   */
  chatId: string;
  /**
   * The selected MODE's tool policy. A tool it denies is NOT REGISTERED —
   * the session never sees it rather than seeing it and being refused.
   *
   * This is the structural half of a mode's gating, and for Dispatch's own
   * tools it is the better half. A guard has to be given the call under a
   * name it recognises, which costs a runtime capability
   * (`guardsMcpToolNames`) that ACP cannot provide and that a future adapter
   * may not either. Absence costs nothing and cannot be misnamed: there is no
   * `worktree` tool to call.
   *
   * It does not replace the guard, which still covers the harness-native
   * tools nothing here can unregister (`Bash`, `Edit`, …) and still backstops
   * these. Two mechanisms because they fail differently.
   */
  toolPolicy?: { allowedTools?: string[]; disallowedTools?: string[] };
  bus: EventBus;
  broker: ManagerMcpBroker;
  /** Persistent-terminal runner for this session (omitted → no `terminal` tool). */
  terminals?: ManagerMcpTerminals;
  /** Worktree catalog for this session (omitted → no `worktree` tool). */
  worktrees?: ManagerMcpWorktrees;
  /** Project-memory runner for this session (omitted → no memory tools). */
  memory?: ManagerMcpMemory;
  /** GitHub PR watcher for this session (omitted → no `watch_pr` tool). */
  github?: ManagerMcpGitHub;
  /**
   * PR-landing surface for this session (omitted → no `approve_pr` tool). Bound
   * only when the project's workflow opts into auto-merge, so the tool's mere
   * PRESENCE is the permission.
   */
  prApproval?: ManagerMcpPrApproval;
  /**
   * PR-CREATION surface (omitted → no `create_pr` tool). Bound whenever the
   * project's workflow has `requirePr`, which is the same condition the trunk
   * guard uses to refuse a raw `gh pr create` — so the refusal always has
   * somewhere to point.
   */
  prCreate?: ManagerMcpPrCreate;
  /**
   * The tracked-PR catalog for this session.
   *
   * Every PR tool reads it to FREEZE a snapshot into its result, which is what
   * lets the transcript render a real card — title, diff size, per-job CI, who
   * is reviewing — instead of the model's prose about it. Optional: without it
   * the tools work exactly as before and their cards fall back to prose.
   */
  prRegistry?: ManagerMcpPrRegistry;
  /**
   * The secret store, bound to this session's project (omitted → no secret
   * tools). Nothing on it returns a value — see `secrets.ts` in shared.
   */
  secrets?: ManagerMcpSecrets;
  /**
   * The app's SSH keys, bound to this chat (omitted → no `ssh_key_*` tools).
   * Nothing on it returns key material — see ssh-key-tools.ts.
   */
  ssh?: ManagerMcpSsh;
  /** The project's issue tracker (omitted → no `issue_*` tools). */
  issues?: ManagerMcpIssues;
  /** This chat's artifact store (omitted → no `artifact_*` tools). See artifact-tools.ts. */
  artifacts?: ManagerMcpArtifacts;
  /** SubApp launcher for this session (omitted → no `run_subapp` tool). */
  runner?: ManagerMcpRunner;
  /**
   * Names of the bundled browser MCP servers this session actually got, so
   * `run_subapp` can tell the agent HOW to look at what it just started.
   *
   * The tool has always claimed the agent could "actually SEE your change
   * running" and then returned a bare URL, which an agent has no way to open.
   * Naming the tool that opens it is the difference between a capability being
   * present and it being used. Empty/omitted → say nothing rather than point at
   * tools this session does not have.
   */
  browserServers?: string[];
  /** Browsers the human could take over (omitted → no `request_browser_takeover`). */
  browserTakeover?: ManagerMcpBrowserTakeover;
  /** MCP prewarm for this session's checkout (omitted → no `prewarm_mcp` tool). */
  prewarm?: ManagerMcpPrewarm;
  /** Chat spawner for this session (omitted → no `spawn_chat` tool). */
  chats?: ManagerMcpChats;
  /** Chat summarizer (omitted → no `chat_summarize` tool). */
  summary?: ManagerMcpSummary;
  /** Stops (and archives) other chats (omitted → no `chat_stop` tool). */
  control?: ManagerMcpChatControl;
  /** Persona discovery for `spawn_chat` (omitted → no `persona_list` tool). */
  personas?: ManagerMcpPersonas;
  /** The integration event feed (omitted → no `events_poll` tool). */
  events?: ManagerMcpEvents;
  /** Chat family lookups (omitted → no `chat_tree` tool). See chat-tree-tool.ts. */
  chatTree?: ManagerMcpChatTree;
  /** Archive/restore without stopping (omitted → no `chat_archive` tool). See chat-archive-tool.ts. */
  archive?: ManagerMcpChatArchive;
  /** The global attention queue (omitted → no `attention_*` tools). See attention-tools.ts. */
  attention?: ManagerMcpAttention;
  /** Project MCP-config editor for this session (omitted → no `mcp_*` tools). */
  mcpConfig?: ManagerMcpConfig;
  /** Instruction/skill/persona authoring for this session (omitted → no `config_*` tools). */
  authoring?: ManagerMcpAuthoring;
  /** Mode authoring for this session (omitted → no `mode_*` tools). */
  modes?: ManagerMcpModes;
  /** Cross-chat read surface (omitted → no `chat_find`/`chat_read`/`project_info`). */
  inspect?: ManagerMcpInspect;
  /** Cross-chat WRITE surface (omitted → no `chat_send`/`chat_ask`/`chat_reply`/`chat_state`). */
  messaging?: ManagerMcpMessaging;
  /** Messages queued for later (omitted → no `chat_wake*`). */
  wakes?: ManagerMcpWakes;
  /** This project's scheduled chats (omitted → no `schedule_*`). */
  schedules?: ManagerMcpSchedules;
  /** What chats use (omitted → no `resource_usage`/`stop_processes`). */
  resources?: ManagerMcpResources;
  /** Registering a new project (omitted → no `project_create` tool). */
  projects?: ManagerMcpProjects;
  /**
   * Guard-exemption surface (omitted → no `request_exemption` tool). Bound
   * whenever the workflow guard is actually ENFORCING, which is the same
   * condition under which a refusal can strand a chat — so the escape hatch
   * exists exactly where the wall does.
   */
  exemptions?: ManagerMcpExemptions;
  /** The session's abort signal — cancels in-flight waits on stop/fork. */
  signal?: AbortSignal;
  /**
   * Subscribe to STEERING messages — a message the human (or a peer with
   * `delivery: "interrupt"`) sent into this chat's open turn. Returns the
   * unsubscribe.
   *
   * The runtime does not interrupt a running tool call to deliver a steering
   * message; it lands after the tool returns. For `Bash` that is right. For a
   * tool whose whole job is to block — `wait`, `wait_for_chat`, `watch_pr`,
   * `chat_ask` — it meant "watch this PR" followed by "actually, stop and do X"
   * left X unread for up to thirty minutes while the agent sat on CI. Those
   * tools hang a listener here so the message ends the wait instead; nothing is
   * lost, because a wait that ends early is simply called again.
   *
   * Omitted → waits ignore steering, exactly as before.
   */
  onSteer?: (listener: () => void) => () => void;
  /**
   * Plugins' agent tools (`ctx.tools`), bound to this session. Served beside
   * Dispatch's own, one `dispatch-plugin-<id>` server per plugin, on both
   * paths: {@link createManagerMcpServers} for in-process, the bridge for HTTP.
   * Omitted — the integration mount, which has no chat to tell a handler
   * about — means no plugin tools.
   */
  pluginTools?: PluginToolsBinding;
  now?: () => number;
}

/* -------------------------------------------------------------------- tools */

/** The manager tool definitions, closed over one session's context. */
export function createManagerTools(ctx: ManagerMcpContext) {
  const { runSubapp, ...workspace } = createWorkspaceTools(ctx);
  const { prewarmMcp, ...mcpConfig } = createMcpConfigTools(ctx);
  const { chatSetMode, chatSetPersona, chatSetTerminalLocation, ...messaging } = createMessagingTools(ctx);
  const { projectInfo, projectList, ...inspect } = createInspectTools(ctx);

  return {
    ...createIssueTools(ctx),
    ...createSecretTools(ctx),
    ...createHumanTools(ctx),
    ...createSessionTools(ctx),
    ...createPrWatchTools(ctx),
    ...createPrReviewTools(ctx),
    ...createPrCreateTools(ctx),
    ...createPrApproveTools(ctx),
    ...createExemptionTools(ctx),
    ...workspace,
    ...createMemoryTools(ctx),
    runSubapp,
    prewarmMcp,
    ...createSpawnChatTools(ctx),
    ...mcpConfig,
    ...createAuthoringTools(ctx),
    ...createModeTools(ctx),
    ...inspect,
    ...messaging,
    ...createConnectorTools(ctx),
    ...createChatTreeTools(ctx),
    ...createChatArchiveTools(ctx),
    ...createAttentionTools(ctx),
    ...createArtifactTools(ctx),
    ...createSshKeyTools(ctx),
    chatSetMode,
    chatSetPersona,
    chatSetTerminalLocation,
    ...createWakeTools(ctx),
    ...createScheduleTools(ctx),
    ...createResourceTools(ctx),
    projectInfo,
    projectList,
    ...createProjectCreateTools(ctx),
  };
}

/* ------------------------------------------------------------- catalog */

/** The complete set of tool definitions the factory builds. */
type ManagerTools = ReturnType<typeof createManagerTools>;

/** A property name on {@link ManagerTools} — `askUser`, `watchPr`, … */
type ManagerToolKey = keyof ManagerTools;

/**
 * The wire name of every tool the factory builds, keyed by the factory's own
 * property name.
 *
 * This is the join that makes the partition TOTAL AT COMPILE TIME, in both
 * directions: `Record<ManagerToolKey, …>` means a tool added to
 * `createManagerTools` with no line here fails the build, and `ManagerToolName`
 * means a line naming a tool the shared registry doesn't know fails it too. The
 * failure being prevented is a tool that compiles, ships, and is served under no
 * server at all — invisible until an agent reaches for it and it isn't there.
 *
 * The literals are checked against the running `tool(...)` definitions by
 * `manager-mcp.test.ts`, which is what catches a typo that is merely a
 * *different* valid name.
 */
const TOOL_WIRE_NAME: Record<ManagerToolKey, ManagerToolName> = {
  issueList: "issue_list",
  issueRead: "issue_read",
  issueCreate: "issue_create",
  issueComment: "issue_comment",
  issueUpdate: "issue_update",
  artifactCreate: "artifact_create",
  artifactUpdate: "artifact_update",
  artifactRead: "artifact_read",
  artifactList: "artifact_list",
  secretRequest: "secret_request",
  secretList: "secret_list",
  secretDelete: "secret_delete",
  ...SSH_TOOL_WIRE_NAMES,
  askUser: "ask_user",
  requestHumanReview: "request_human_review",
  requestBrowserTakeover: "request_browser_takeover",
  wait: "wait",
  waitForChat: "wait_for_chat",
  contextUsage: "context_usage",
  compactContext: "compact_context",
  watchPr: "watch_pr",
  resolveThread: "resolve_thread",
  postReview: "post_review",
  requestReview: "request_review",
  createPr: "create_pr",
  approvePr: "approve_pr",
  requestExemption: "request_exemption",
  terminal: "terminal",
  terminalOutput: "terminal_output",
  worktree: "worktree",
  remember: "remember",
  recall: "recall",
  forget: "forget",
  memoryList: "memory_list",
  memorySearch: "memory_search",
  memoryHistory: "memory_history",
  memorySimilar: "memory_similar",
  runSubapp: "run_subapp",
  prewarmMcp: "prewarm_mcp",
  spawnChat: "spawn_chat",
  mcpList: "mcp_list",
  mcpAdd: "mcp_add",
  mcpRemove: "mcp_remove",
  configList: "config_list",
  configRead: "config_read",
  configWrite: "config_write",
  configDelete: "config_delete",
  modeList: "mode_list",
  modeRead: "mode_read",
  modeWrite: "mode_write",
  modeDelete: "mode_delete",
  chatFind: "chat_find",
  chatRead: "chat_read",
  chatSend: "chat_send",
  chatAsk: "chat_ask",
  chatReply: "chat_reply",
  chatState: "chat_state",
  chatSummarize: "chat_summarize",
  chatStop: "chat_stop",
  personaList: "persona_list",
  eventsPoll: "events_poll",
  chatTree: "chat_tree",
  chatArchive: "chat_archive",
  attentionList: "attention_list",
  attentionDismiss: "attention_dismiss",
  attentionAnswer: "attention_answer",
  chatSetMode: "chat_set_mode",
  chatSetPersona: "chat_set_persona",
  chatSetTerminalLocation: "chat_set_terminal_location",
  ...LATER_TOOL_WIRE_NAMES,
  projectInfo: "project_info",
  projectList: "project_list",
  projectCreate: "project_create",
};

/**
 * The compile-time half of `MANAGER_TOOL_EXTERNAL`'s guarantee, in the same
 * shape as {@link TOOL_WIRE_NAME}: every tool the FACTORY builds has a verdict.
 * The shared record is already total over the registry; this is what ties the
 * registry to the factory, so a tool that exists only in one of them fails the
 * build rather than being served to an integration by accident.
 */
const TOOL_EXTERNAL: Record<ManagerToolKey, boolean> = Object.fromEntries(
  (Object.keys(TOOL_WIRE_NAME) as ManagerToolKey[]).map((key) => [
    key,
    MANAGER_TOOL_EXTERNAL[TOOL_WIRE_NAME[key]],
  ]),
) as Record<ManagerToolKey, boolean>;

/**
 * The tool policy an EXTERNAL context is built with: a denylist of every tool
 * that is not external, by the qualified name {@link boundToolsByCategory}
 * checks. Reusing the mode-policy seam means the rule is enforced at
 * registration — a tool outside the set is never on the server, rather than
 * present and refusing — and that it composes with whatever the token's
 * bindings leave bound.
 */
export function externalToolPolicy(): { disallowedTools: string[] } {
  return {
    disallowedTools: (Object.keys(TOOL_WIRE_NAME) as ManagerToolKey[])
      .filter((key) => !TOOL_EXTERNAL[key])
      .map((key) => managerToolQualifiedName(TOOL_WIRE_NAME[key])),
  };
}

/**
 * Which session binding gates a manager tool being OFFERED to the agent (see
 * {@link boundTools}). `null` = always offered. The catalog view reads this to
 * mark each tool `available` for a given session's bindings.
 *
 * Spelled as a COMPLETE record over {@link ManagerToolName}: an omitted tool used
 * to read as `null`/always-available, so a newly gated tool would quietly report
 * itself available on a session that could not call it.
 */
const MANAGER_TOOL_GATE: Record<ManagerToolName, ManagerToolBinding | null> = {
  ask_user: null,
  request_human_review: null,
  request_browser_takeover: "browser",
  wait: null,
  wait_for_chat: null,
  context_usage: null,
  compact_context: null,
  watch_pr: "github",
  resolve_thread: "github",
  post_review: "github",
  request_review: "github",
  create_pr: "prCreate",
  approve_pr: "prApproval",
  request_exemption: "exemptions",
  terminal: "terminals",
  terminal_output: "terminals",
  worktree: "worktrees",
  remember: "memory",
  recall: "memory",
  forget: "memory",
  memory_list: "memory",
  memory_search: "memory",
  memory_history: "memory",
  memory_similar: "memory",
  run_subapp: "runner",
  prewarm_mcp: "prewarm",
  spawn_chat: "chats",
  mcp_list: "mcpConfig",
  mcp_add: "mcpConfig",
  mcp_remove: "mcpConfig",
  config_list: "authoring",
  config_read: "authoring",
  config_write: "authoring",
  config_delete: "authoring",
  mode_list: "authoring",
  mode_read: "authoring",
  mode_write: "authoring",
  mode_delete: "authoring",
  chat_find: "inspect",
  chat_read: "inspect",
  chat_send: "messaging",
  chat_ask: "messaging",
  chat_reply: "messaging",
  chat_state: "messaging",
  chat_summarize: "summary",
  chat_stop: "control",
  persona_list: "personas",
  events_poll: "events",
  chat_tree: "chatTree",
  chat_archive: "archive",
  attention_list: "attention",
  attention_dismiss: "attention",
  attention_answer: "attention",
  chat_set_mode: "messaging",
  chat_set_persona: "messaging",
  chat_set_terminal_location: "messaging",
  ...LATER_TOOL_GATES,
  project_info: "inspect",
  project_list: "inspect",
  project_create: "projects",
  secret_request: "secrets",
  secret_list: "secrets",
  secret_delete: "secrets",
  ...SSH_TOOL_GATES,
  issue_list: "issues",
  issue_read: "issues",
  issue_create: "issues",
  issue_comment: "issues",
  issue_update: "issues",
  artifact_create: "artifacts",
  artifact_update: "artifacts",
  artifact_read: "artifacts",
  artifact_list: "artifacts",
};

/** The session bindings that gate manager tools. */
export type ManagerToolBinding =
  | "github"
  | "prApproval"
  | "prCreate"
  | "exemptions"
  | "terminals"
  | "worktrees"
  | "memory"
  | "runner"
  | "prewarm"
  | "chats"
  | "mcpConfig"
  | "authoring"
  | "inspect"
  | "messaging"
  | "wakes" | "schedules" | "resources"
  | "summary"
  | "control"
  | "personas"
  | "events"
  | "chatTree"
  | "archive"
  | "attention"
  | "secrets"
  | "ssh"
  | "issues"
  | "artifacts"
  | "browser"
  | "projects";

/** Which bindings a session has — decides which tools are offered/available. */
export type ManagerToolBindings = Partial<Record<ManagerToolBinding, boolean>>;

/**
 * Which tools this session can actually be offered — each is only meaningful
 * when its backing service is wired in, so a dead one is omitted rather than
 * offered and then refused.
 *
 * FINER than {@link MANAGER_TOOL_GATE} on purpose: the catalog answers "does this
 * kind of session have GitHub", while registration answers "does THIS GitHub
 * surface implement `resolveThread`". A total record rather than the array of
 * conditional spreads it replaces, so a new tool cannot be built by the factory
 * and then silently left out of every server.
 */
function boundTools(ctx: ManagerMcpContext): Record<ManagerToolName, boolean> {
  const github = Boolean(ctx.github);
  return {
    ask_user: true,
    request_human_review: true,
    // Only where a bundled browser with a preview is attached: the tool is a
    // card about a browser, and a backend-only project should not carry it.
    request_browser_takeover: Boolean(ctx.browserTakeover?.servers.length && ctx.broker.requestBrowserTakeover),
    wait: true,
    wait_for_chat: true,
    context_usage: true,
    compact_context: true,
    watch_pr: github,
    // Working a review round needs BOTH halves: resolving what you fixed, and
    // re-queueing the reviewer afterwards. Each is gated on its own binding so a
    // GitHub surface missing one still offers the other.
    resolve_thread: Boolean(ctx.github?.resolveThread),
    request_review: Boolean(ctx.github?.requestReviewers),
    // Bound only where the project configured a Dispatch reviewer — the same
    // shape as `approve_pr`'s auto-merge gate, so the ability to speak AS a
    // reviewer is absent (not merely discouraged) everywhere it wasn't asked for.
    post_review: Boolean(ctx.github?.submitReview),
    // Only on a project whose change ships through PRs — which is also the only
    // place the guard refuses a raw `gh pr create`, so the two stay in step.
    create_pr: Boolean(ctx.prCreate),
    // Only when the project opted into auto-merge — no binding, no way to merge.
    approve_pr: Boolean(ctx.prApproval),
    // Bound only where a guard is actually ENFORCING — the escape hatch exists
    // exactly where the wall does, and nowhere else offers it as a thing to try.
    request_exemption: Boolean(ctx.exemptions),
    terminal: Boolean(ctx.terminals),
    terminal_output: Boolean(ctx.terminals),
    // Bound whenever the session has a project to cut trees in — and the shell
    // guard's refusal of a raw `git` tree-cut points here, so the two ship together.
    worktree: Boolean(ctx.worktrees),
    // The write surface plus the curation reads — all bound to the same project,
    // so a session either has memory or it doesn't.
    remember: Boolean(ctx.memory),
    recall: Boolean(ctx.memory),
    forget: Boolean(ctx.memory),
    memory_list: Boolean(ctx.memory),
    memory_search: Boolean(ctx.memory),
    memory_history: Boolean(ctx.memory),
    memory_similar: Boolean(ctx.memory),
    run_subapp: Boolean(ctx.runner),
    prewarm_mcp: Boolean(ctx.prewarm),
    // Spawning a sibling chat needs a project to spawn INTO and a live session to
    // route the consent prompt through; both are bound together or not at all.
    spawn_chat: Boolean(ctx.chats),
    mcp_list: Boolean(ctx.mcpConfig),
    mcp_add: Boolean(ctx.mcpConfig),
    mcp_remove: Boolean(ctx.mcpConfig),
    // Authoring instructions + skills. All four together: listing without
    // reading, or writing without deleting, is half a curation surface.
    config_list: Boolean(ctx.authoring),
    config_read: Boolean(ctx.authoring),
    config_write: Boolean(ctx.authoring),
    config_delete: Boolean(ctx.authoring),
    // Modes share the catalog gate but bind on their own surface: a session can
    // author prose without having a mode store to write into.
    mode_list: Boolean(ctx.modes),
    mode_read: Boolean(ctx.modes),
    mode_write: Boolean(ctx.modes),
    mode_delete: Boolean(ctx.modes),
    // Read-only cross-chat inspection. Bound together because they're one
    // workflow — find the chat, read it, then read its project's config.
    chat_find: Boolean(ctx.inspect),
    chat_read: Boolean(ctx.inspect),
    project_info: Boolean(ctx.inspect),
    project_list: Boolean(ctx.inspect),
    project_create: Boolean(ctx.projects),
    secret_request: Boolean(ctx.secrets),
    secret_list: Boolean(ctx.secrets),
    secret_delete: Boolean(ctx.secrets),
    ...sshToolsBound(ctx),
    // Read and write together: an agent handling an issue that can read it but
    // not say anything on it has no way to report back where the reporter looks.
    issue_list: Boolean(ctx.issues),
    issue_read: Boolean(ctx.issues),
    issue_create: Boolean(ctx.issues),
    issue_comment: Boolean(ctx.issues),
    issue_update: Boolean(ctx.issues),
    // All four or none: an agent that can publish but not read back cannot see
    // that its page threw, which is most of what makes iterating on one work.
    artifact_create: Boolean(ctx.artifacts),
    artifact_update: Boolean(ctx.artifacts),
    artifact_read: Boolean(ctx.artifacts),
    artifact_list: Boolean(ctx.artifacts),
    // Cross-chat MESSAGING — the write path. All four together: a chat that can
    // ask must be able to reply, or the other half of every conversation is a
    // chat holding an askId with no tool that takes one.
    chat_send: Boolean(ctx.messaging),
    chat_ask: Boolean(ctx.messaging),
    chat_reply: Boolean(ctx.messaging),
    chat_state: Boolean(ctx.messaging),
    chat_summarize: Boolean(ctx.summary),
    chat_stop: Boolean(ctx.control),
    persona_list: Boolean(ctx.personas),
    events_poll: Boolean(ctx.events),
    chat_tree: Boolean(ctx.chatTree),
    chat_archive: Boolean(ctx.archive),
    attention_list: Boolean(ctx.attention?.list),
    attention_dismiss: Boolean(ctx.attention?.dismiss),
    attention_answer: Boolean(ctx.attention?.answer),
    // The posture writes ride the same binding: re-pointing a chat's mode or
    // persona is the same kind of reach into another chat as sending to it.
    chat_set_mode: Boolean(ctx.messaging),
    chat_set_persona: Boolean(ctx.messaging),
    chat_set_terminal_location: Boolean(ctx.messaging?.setTerminalLocation),
    ...laterToolsBound(ctx),
  };
}

/** A catalog descriptor for one manager tool (no live session needed). */
export interface ManagerToolDescriptor {
  /** Bare tool name, e.g. "wait". */
  name: string;
  /** Category server serving it, e.g. "session". */
  category: ManagerCategory;
  /** Fully-qualified name the agent sees, e.g. "mcp__dispatch-session__wait". */
  qualifiedName: string;
  description: string;
  /** JSON Schema (draft 2020-12) of the tool's input parameters. */
  inputSchema: Record<string, unknown>;
  /** Whether the tool is offered given the supplied session bindings. */
  available: boolean;
}

/** No-op bus/broker for descriptor extraction — the tool factory only READS the
 *  static metadata (name/description/schema) at build time; no handler runs, so
 *  these are never actually invoked. */
const NOOP_DESCRIPTOR_CTX = {
  chatId: "",
  bus: { publish() {}, subscribe: () => () => {}, on: () => () => {} } as unknown as EventBus,
  broker: {
    has: () => false,
    getStatus: () => undefined,
    getContextUsage: async () => null,
    compact: () => {},
    markPrWatched: () => {},
    acquireSlot: async () => {},
    noteWaitingOn: () => {},
    askUser: async () => ({ status: "declined" as const }),
    requestHumanReview: async () => ({ status: "dismissed" as const }),
  } as ManagerMcpBroker,
} satisfies ManagerMcpContext;

/**
 * Enumerate every manager tool as a catalog descriptor — the SINGLE SOURCE the
 * MCP catalog endpoint consumes, derived from the very same {@link createManagerTools}
 * definitions the SDK registration uses (name/description/`inputSchema` come off
 * each `tool(...)` result, so the two can never drift). `createManagerTools`
 * always builds every definition regardless of ctx — the ctx bindings only
 * decide which are REGISTERED — so a no-op ctx yields every tool's static shape.
 * `bindings` reflects which backing services the session has, so gated tools
 * (watch_pr/terminal/remember/recall/forget/run_subapp) report the right `available`.
 */
export function managerToolDescriptors(
  bindings: ManagerToolBindings = {},
): ManagerToolDescriptor[] {
  const tools = createManagerTools(NOOP_DESCRIPTOR_CTX);
  return (Object.keys(tools) as ManagerToolKey[]).map((key) => {
    const name = TOOL_WIRE_NAME[key];
    const gate = MANAGER_TOOL_GATE[name];
    return {
      name,
      category: MANAGER_TOOL_CATEGORY[name],
      qualifiedName: managerToolQualifiedName(name),
      description: tools[key].description,
      inputSchema: z.toJSONSchema(z.object(tools[key].inputSchema as z.ZodRawShape)) as Record<
        string,
        unknown
      >,
      available: gate === null ? true : Boolean(bindings[gate]),
    };
  });
}

/**
 * Build Dispatch's own MCP servers for one session — one per {@link ManagerCategory},
 * keyed by the server name the runtime should register it under.
 *
 * A PARTITION, not a factory per server: `createManagerTools` assembles every
 * definition, and this only decides which server each one is handed to. The
 * families share `textResult`, tool-kit.ts and the PR renderers (pr-tool-kit.ts)
 * rather than each keeping a copy that could drift.
 *
 * Plain MCP-SDK `McpServer`s, not provider configs: the agent sees the tools as
 * `mcp__dispatch-session__wait`, `mcp__dispatch-github__create_pr`, and so on,
 * whichever runtime mounts them. Claude takes each one in-process, wrapped as
 * `{ type: "sdk", instance }` by `claudeSdkMcpServers` at its own boundary;
 * Codex/goose reach them over HTTP through {@link createManagerCategoryServer}.
 * A category with no bound tool on this session is omitted entirely rather than
 * registered empty, so a session without GitHub advertises no `dispatch-github`
 * at all.
 */
export function createManagerMcpServers(ctx: ManagerMcpContext): Record<string, McpServer> {
  const servers: Record<string, McpServer> = {};
  for (const [category, categoryTools] of boundToolsByCategory(ctx)) {
    servers[managerServerName(category)] = buildCategoryServer(ctx, category, categoryTools);
  }
  // After Dispatch's own, and under names they can never take: every
  // category is `dispatch-<category>`, every plugin `dispatch-plugin-<id>`.
  Object.assign(servers, ctx.pluginTools?.servers());
  return servers;
}

/** This session's bound tools, grouped by the category that serves them. */
function boundToolsByCategory(
  ctx: ManagerMcpContext,
): Map<ManagerCategory, ManagerTools[ManagerToolKey][]> {
  const tools = createManagerTools(ctx);
  const bound = boundTools(ctx);
  const byCategory = new Map<ManagerCategory, ManagerTools[ManagerToolKey][]>();
  for (const key of Object.keys(tools) as ManagerToolKey[]) {
    const name = TOOL_WIRE_NAME[key];
    if (!bound[name]) continue;
    const category = MANAGER_TOOL_CATEGORY[name];
    // The mode's policy, by the QUALIFIED name the agent would call — the
    // same string a denylist is written in. A denied tool is dropped here,
    // so it is never registered on its category server at all.
    if (!isToolAllowed(`mcp__${managerServerName(category)}__${name}`, ctx.toolPolicy)) {
      continue;
    }
    const list = byCategory.get(category);
    if (list) list.push(tools[key]);
    else byCategory.set(category, [tools[key]]);
  }
  return byCategory;
}

function buildCategoryServer(
  ctx: ManagerMcpContext,
  category: ManagerCategory,
  categoryTools: ManagerTools[ManagerToolKey][],
): McpServer {
  const server = new McpServer({ name: managerServerName(category), version: "1.0.0" });
  for (const def of categoryTools) {
    const { name, description, inputSchema, handler } = withSlotReacquire(ctx, category, def);
    // The cast is the heterogeneous list's, not a shape mismatch: each
    // definition's handler is typed by its OWN schema, which a
    // `ManagerTools[ManagerToolKey]` union cannot express to `registerTool`.
    server.registerTool(name, { description, inputSchema }, handler as never);
  }
  return server;
}

/**
 * Build ONE category server for a session — the HTTP bridge's entry point,
 * which serves a single category per HTTP path.
 *
 * Constructs ONLY the category asked for. Going through
 * {@link createManagerMcpServers} and discarding the rest would build eight MCP
 * `Server` instances per Codex tool call and leak seven of them: the bridge
 * closes the one it returns when the response closes, and nothing ever closes
 * the others.
 *
 * Returns undefined when this session has no bound tool in that category, which
 * the bridge answers as a 404 rather than as an empty server that lists nothing.
 */
export function createManagerCategoryServer(
  ctx: ManagerMcpContext,
  category: ManagerCategory,
): McpServer | undefined {
  const categoryTools = boundToolsByCategory(ctx).get(category);
  return categoryTools?.length ? buildCategoryServer(ctx, category, categoryTools) : undefined;
}

/**
 * Make a BLOCKING tool re-acquire a concurrency slot before its answer returns.
 *
 * Applied to every tool whose `classifyActivity` state is blocked-class — the
 * same classification the slot cap releases on (`holdsSlot` in the broker), so
 * "this tool frees a slot" and "this tool takes one back" cannot drift apart,
 * and a newly classified blocking tool gets the gate without being named here.
 * Non-blocking tools are returned untouched.
 *
 * The hold is on the RESULT, after the handler has done its waiting: the chat's
 * subprocess is already idle, so nothing is paused and nothing is lost. A
 * `waiting_human` state marks the resume as human-answered, which the scheduler
 * admits first. The call's own abort and the session's both end the hold —
 * an answer returning into a torn-down turn needs no slot.
 */
export function withSlotReacquire<T extends Pick<ManagerToolDefinition<never>, "name" | "handler">>(
  ctx: ManagerMcpContext,
  category: ManagerCategory,
  def: T,
): T {
  const state = classifyActivity(`mcp__${managerServerName(category)}__${def.name}`);
  if (activityClass(state) !== "blocked") return def;
  const human = state === "waiting_human";
  const now = ctx.now ?? (() => Date.now());
  const handler = (async (args: never, extra: unknown) => {
    const started = now();
    const result = await def.handler(args, extra);
    // A call that returned quickly never really gave anything up — the slot it
    // released on the way in is at most briefly double-counted on the way out,
    // which is the pre-#358 burst and is cheap. Holding ITS result for a slot
    // is not: a `wait_for_chat` on a chat that already finished returns in
    // milliseconds, and a cold start admitted in that window would have kept
    // the result waiting for its whole turn, at every quick spawn or peer
    // call. Only a call that genuinely waited re-queues. (The short GitHub
    // calls this once had to absorb are no longer blocked-class at all — see
    // `isRemoteWait` in metrics-activity.ts.)
    if (now() - started < SLOT_REACQUIRE_MIN_MS) return result;
    await ctx.broker
      .acquireSlot(ctx.chatId, { human, signal: combinedSignal(extraSignal(extra), ctx.signal) })
      .catch(logger("manager-mcp").swallow("slot not re-acquired", { chatId: ctx.chatId }, { level: "debug" }));
    return result;
  }) as T["handler"];
  return { ...def, handler };
}

/**
 * How long a blocking tool must have blocked before its answer is held for a
 * slot. Below this the chat resumes at once, as it did before the resume queue;
 * above it the chat has plausibly lost its slot to admission and must get one
 * back. Two seconds: longer than any GitHub round trip, shorter than any wait.
 */
export const SLOT_REACQUIRE_MIN_MS = 2_000;
