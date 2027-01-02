/**
 * THE HARNESS INTERFACE.
 *
 * A "harness" is the agent runtime that actually executes a chat: Claude Code
 * (via the Agent SDK) or Codex (via `codex app-server`). Everything above this
 * file — the SessionBroker, the store, the wire protocol, the client — speaks
 * only the neutral vocabulary declared here. Everything below it is one
 * adapter's problem.
 *
 * WHY A SEAM AT ALL. Before this existed the broker imported the Agent SDK's
 * `Options` and `Query` types verbatim, switched on the SDK's raw message union,
 * and called SDK-only control methods (`setPermissionMode`, `supportedModels`).
 * Three different runtimes' worth of concepts were fused into one 2800-line
 * class, so "run this chat on something else" was not a configuration — it was a
 * rewrite.
 *
 * WHAT THE SEAM IS SHAPED LIKE. Both runtimes turn out to agree on the same
 * five nouns, which is what makes one interface honest rather than a lowest
 * common denominator:
 *
 *   session   a long-lived conversation with an id that can be resumed later
 *             (SDK session / Codex thread)
 *   turn      one user message and everything the agent does in response
 *   item      a thing that happened inside a turn — assistant text, a tool call,
 *             a tool result, reasoning
 *   ask       the agent blocking on the human: a permission prompt or a
 *             structured question
 *   budget    tokens spent, context remaining, and the account-level rate limit
 *             that can pause the whole thing
 *
 * So an adapter's whole job is: accept a {@link HarnessSessionSpec}, translate
 * it into its runtime's native launch config, and translate that runtime's
 * event stream into {@link HarnessEvent}. Nothing else leaks.
 *
 * WHAT IS DELIBERATELY *NOT* HERE. Dispatch policy — the manager-tools
 * directive, the workflow contract, memory injection, which mode maps to which
 * posture — stays in the broker and arrives as neutral input (system-prompt
 * appends, a permission posture, a tool-guard predicate). An adapter decides how
 * to *deliver* policy on its runtime; it never decides what the policy is.
 */
import type { McpCommand } from "./process-ownership.js";
import type {
  Effort,
  PermissionMode,
  ModelOption,
  McpServerConfig,
  ImageRef,
  HarnessKind,
  SlashCommandInfo,
  TokenFigures,
  RuntimeLoginStatus,
  ContextUsage,
  ResetGrant,
  ResetSpendOutcome,
} from "./index.js";

/**
 * The host's `AbortSignal`, named without naming it. This file moved here from
 * the server, and shared compiles with no ambient types (it is bundled into the
 * browser too), so `AbortSignal` is not a name in scope. Resolved in the
 * CONSUMER's environment instead, the way `PluginFetch` resolves `fetch`.
 */
export type HostAbortSignal = typeof globalThis extends { AbortSignal: { prototype: infer T } } ? T : never;

/* ------------------------------------------------------------- capabilities */

/**
 * What a given harness can actually do.
 *
 * Read by the UI so it can HIDE what a harness lacks rather than render a
 * control that silently does nothing. Every field is a real behavioral
 * difference we found in the two runtimes — not speculative future-proofing.
 */
export interface HarnessCapabilities {
  /**
   * Every tool call can be gated individually. Claude prompts per tool via
   * `canUseTool`; Codex only asks about command execution, file changes, and
   * permission escalations — an MCP tool call is not individually approvable.
   */
  toolPermissions: boolean;
  /** A structured multiple-choice question channel back to the human. */
  questions: boolean;
  /** Named subagents with their own prompt / model / effort. */
  subagents: boolean;
  /** Filesystem-discovered skills. */
  skills: boolean;
  /** In-band context compaction the host can trigger. */
  compaction: boolean;
  /**
   * {@link HarnessSession.compact} and {@link HarnessSession.clear} are
   * ordinary TURNS on the runtime's input — Claude's `/compact` and `/clear`
   * are slash commands the CLI answers with a result like any message — and
   * each ends with its own `turn-end`.
   *
   * The host then queues them in its outbox behind a running turn and opens a
   * turn for each, exactly as for a message. Calling them on the side instead
   * dropped a compaction asked of a session that had not started yet, and left
   * the chat reading idle while the runtime was busy summarising.
   *
   * Absent (Codex), `compact()` is a control call the host fires and forgets,
   * and a `/clear` retires the native session. Optional; absent is false.
   */
  controlTurns?: boolean;
  /** Fork a session at a chosen point into a new one. */
  fork: boolean;
  /** Account-level rate-limit reporting (see {@link Harness.readLimits}). */
  usageLimits: boolean;
  /** Switch model without restarting the session. */
  liveModelSwitch: boolean;
  /**
   * The runtime enforces {@link HarnessSessionSpec.contextTokenLimit} ITSELF,
   * mid-turn. Only then does a moved limit justify retiring and resuming the
   * session (see {@link HarnessSession.setContextTokenLimit}); a runtime that
   * ignores the field gets only the host's turn-end check, which reads Settings
   * live — restarting goose for a limit it never reads would just cost it its
   * session where the agent cannot `session/load`. Optional; absent is false.
   */
  nativeContextLimit?: boolean;
  /** Switch permission posture without restarting the session. */
  livePermissionSwitch: boolean;
  /**
   * Reasoning-effort levels this runtime accepts. Codex additionally offers
   * "ultra" on some models, which Dispatch's shared `Effort` enum has no member
   * for; the adapter clamps it. The UI renders only these.
   */
  efforts: Effort[];
  /**
   * True when the runtime can BLOCK a tool call before it runs on the strength
   * of a host-side predicate (Claude's PreToolUse hook). When false the
   * workflow guard degrades to deny-at-approval plus interrupt-on-sighting;
   * see the Codex adapter for exactly what that costs.
   */
  preToolGuard: boolean;
  /**
   * True when the guard sees an MCP call under its QUALIFIED
   * `mcp__<server>__<tool>` name.
   *
   * Separate from {@link preToolGuard} because they fail independently, and
   * ACP is the proof: it vetoes before the call (so `preToolGuard` is true and
   * earns its name), but its permission requests carry no extension/server —
   * only a title like `worktree · …` — so `worktree` is the most it can
   * recover. A denylist entry of `mcp__dispatch-workspace__worktree` simply
   * does not match, and the call becomes a prompt a human can approve.
   *
   * It matters because a posture is mostly a list of MCP tools. `Bash` and
   * `Edit` are named the same everywhere and are caught on every runtime;
   * everything that moves a PR, cuts a worktree or writes config is namespaced
   * and is only enforceable where this is true.
   */
  guardsMcpToolNames: boolean;
  /**
   * How this runtime wants Dispatch's own `mcp__dispatch-*__*` tools attached.
   *
   * The one place a runtime difference legitimately reaches the broker, because
   * the two answers need different things BUILT: "in-process" needs a live
   * server object wired to the real services, "http" needs a minted bearer
   * grant against the bridge. Pretending these are interchangeable would mean
   * constructing both every time. See services/mcp/manager-http.ts.
   */
  managerTransport: "in-process" | "http";
}

/* ------------------------------------------------------------------- limits */

/**
 * One rolling usage window, normalized across runtimes.
 *
 * Claude only tells us about a limit by ending a turn with an English sentence
 * ("You've hit your session limit · resets 4:50pm"), so its windows are
 * populated only at the moment of failure and `usedPercent` stays undefined.
 * Codex reports the same thing continuously and numerically. The shape is the
 * union of both so the UI can show a meter when there is one and fall back to
 * "paused until 4:50pm" when there isn't.
 */
export interface HarnessLimitWindow {
  /** 0–100, when the runtime reports it. */
  usedPercent?: number;
  /** Length of the rolling window in minutes, when known. */
  windowMinutes?: number;
  /** Epoch ms at which this window resets. */
  resetsAt?: number;
}

/** How a limit read may answer. */
export interface HarnessLimitReadOpts {
  /**
   * Answer from the runtime or not at all: a failed read THROWS instead of
   * falling back to the last cached snapshot. The limit history needs this —
   * a cached answer recorded as a fresh read advances "last read" on an
   * account nobody reached, and a cache last written by a one-bucket push
   * looks like every other window vanished.
   */
  fresh?: boolean;
}

/** Account-level usage state, as far as the harness will tell us. */
export interface HarnessLimits {
  /** The shorter/primary window (Codex: `primary`). */
  primary?: HarnessLimitWindow;
  /** The longer/secondary window, when the plan has one. */
  secondary?: HarnessLimitWindow;
  /** Plan name the runtime reports, for display only. */
  planType?: string;
  /**
   * Every window, named, for a runtime with more than a primary and secondary.
   * When present it is what the usage card shows; `primary`/`secondary` stay
   * the ones the resume scheduler and gauge read.
   */
  windows?: Array<HarnessLimitWindow & { title: string }>;
  /** True when the account is currently OUT of budget, not merely near it. */
  reached?: boolean;
  /** Machine-readable reason when `reached`, e.g. "usage_limit_reached". */
  reachedType?: string;
  /**
   * EVERY window across every metered bucket, with ids stable for the account
   * — what the limit history records. Kept apart from `windows` because that
   * list drives the card and the exhaustion check, and a side bucket (Codex's
   * `premium`) at 100% must not mark the whole account out.
   */
  tracked?: Array<HarnessLimitWindow & { id: string; title: string }>;
  /** Backend-granted reset credits still available (Codex). */
  resetCredits?: number;
  /**
   * Early resets the account holds, one entry per grant, as the runtime names
   * them. Claude reports dated grants ("One full limit reset (November 2026)",
   * 1 of 1 left, use by Dec 10). Absent means the runtime reports none.
   */
  resetGrants?: ResetGrant[];
  /** One line on how to spend a reset, in the runtime's own terms. */
  resetHint?: string;
  /**
   * The last read FAILED and these are the last good windows (or none), kept so
   * a meter doesn't blank on a transient blip. Only ever set on a non-`fresh`
   * read — a fresh one throws instead.
   */
  stale?: boolean;
  /** Why the last read failed: "rate_limited" | "unauthenticated" | "unavailable" | message. */
  error?: string;
}

/**
 * A usage limit that ended a turn — the thing {@link ResumeScheduler} arms on.
 *
 * This is the ONE place the two runtimes differ in kind rather than degree:
 * Claude hands us prose we must parse, Codex hands us an error code plus an
 * exact reset timestamp. Normalizing here means the scheduler stopped owning a
 * regex, and the Codex path is strictly more reliable than the Claude one.
 */
export interface HarnessLimitHit {
  /** Epoch ms the window reopens; undefined when the runtime wouldn't say. */
  resetsAt?: number;
  /** Verbatim text to show on the paused card. */
  reason: string;
}

/* ------------------------------------------------------------------ account */

/**
 * Which login a runtime call runs under — a subscription, resolved.
 *
 * Only ever a directory and the env that selects it. The login itself was made
 * by the provider's CLI; an adapter applies `env` to what it spawns and must
 * never read a credential out of `configDir`.
 */
export interface HarnessAccount {
  subscriptionId: string;
  /** The provider config dir in effect, resolved (never absent). */
  configDir: string;
  /**
   * Env to overlay on the runtime's process. Empty for the provider's default
   * account, so a chat on it inherits the server's env exactly as before.
   */
  env: Record<string, string>;
}

/* --------------------------------------------------------------- session in */

/** A subagent definition, neutral across runtimes. */
export interface HarnessAgentSpec {
  id: string;
  description: string;
  prompt: string;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  permissionMode?: PermissionMode;
  effort?: Effort;
}

/** A skill directory to expose to the session. */
export interface HarnessSkillSpec {
  /** Directory containing SKILL.md, already materialized on disk. */
  dir: string;
  name: string;
}

/**
 * What the runtime knows about ONE tool call beyond its name and input — the
 * facts a guard needs that are not the model's to supply.
 *
 * Kept out of `input` on purpose. The Claude adapter used to splice the hook's
 * `cwd` into the tool input so the broker could find it, which meant a tool
 * that genuinely takes a `cwd` argument and the directory the runtime ran it in
 * were indistinguishable — and the guard-blocked row showed an argument the
 * model never passed.
 *
 * Every field is optional: an adapter fills what its runtime reports and no
 * more. A guard that needs a missing fact falls back to what the host knew at
 * session start (the workflow guard) or stands down (the subagent cwd guard).
 */
export interface HarnessToolGuardContext {
  /** The directory the runtime is running THIS call in, when it says. */
  cwd?: string;
  /** What reads the command of a tool named `Bash`, when it is not bash: goose on Windows runs PowerShell. */
  shell?: "posix" | "powershell";
  /** The runtime's own id for the subagent that made the call. Absent means the main loop. */
  agentId?: string;
  /**
   * The tool_use id of the call that spawned that subagent (its run id), when
   * the adapter can name it. The host can usually recover it from
   * {@link toolUseId}, but not before it has seen the call's row.
   */
  parentToolUseId?: string;
  /** The runtime's id for this call. */
  toolUseId?: string;
}

/**
 * A host-side veto on a tool call, evaluated BEFORE the call runs where the
 * runtime allows it.
 *
 * This is how every Dispatch guard — the mode's tool policy, the workflow
 * contract and its exemptions, the background-shell, worktree, issue-create
 * and subagent-cwd guards — reaches into a runtime without the broker knowing
 * whether that runtime has hooks. The broker composes them into ONE of these;
 * adapters only call it. Resolve to a string to block with that reason, or
 * null to allow. Adapters wire it to the best mechanism they have (Claude: a
 * PreToolUse hook; Codex: auto-deny at the approval prompt and interrupt on
 * sighting; goose: decline at the permission request) and advertise the
 * difference via {@link HarnessCapabilities.preToolGuard}.
 *
 * Async because some guards need I/O — the subagent cwd guard walks the disk
 * for a worktree root, the issue guard asks whose repo `-R` names. It is also
 * STATEFUL: a call can burn a one-shot exemption, and the cwd guard records
 * where each thread is. So call it exactly once per tool call.
 */
export type HarnessToolGuard = (
  toolName: string,
  input: Record<string, unknown>,
  ctx: HarnessToolGuardContext,
) => Promise<string | null>;

/** Everything needed to open a session, in neutral terms. */
/**
 * A mode's tool gate: an allowlist (absent = everything) and a denylist over
 * it. An allowlist that is DEFINED BUT EMPTY permits nothing — the strictest
 * policy expressible, and the one a `.length` check turns into the loosest.
 */
export interface HarnessToolPolicy {
  allowedTools?: string[];
  disallowedTools?: string[];
}

export interface HarnessSessionSpec {
  /** Working directory for the session. */
  cwd?: string;
  /** Starting permission posture. */
  permissionMode: PermissionMode;
  /** Starting reasoning effort. */
  effort: Effort;
  /** Model id from this harness's own picker, or undefined for its default. */
  model?: string;
  /**
   * The real context window, when the broker could resolve one — see
   * {@link Harness.contextWindow}. Preferred over whatever the runtime
   * volunteers mid-turn, which for goose is a constant unrelated to the model.
   */
  contextWindow?: number;
  /**
   * Blocks appended to the runtime's stock system prompt, in order. The broker
   * builds these (manager tools, workflow contract, mode overlay, project
   * instructions, memory) with no idea which runtime receives them.
   */
  systemPromptAppends: string[];
  /** The single agent this session runs as, when one is pinned. */
  agent?: HarnessAgentSpec;
  /**
   * Tool gating from the selected MODE: an allowlist (absent = everything) and
   * a denylist over it, in the runtime's own tool names.
   *
   * ADVISORY, and measured as such. Handing these to the runtime does drop the
   * named BUILT-IN tools from the model's catalogue, which is the cheap win —
   * no description in context, and nothing to reach for. It does NOT reliably
   * drop MCP tools: a global chat given `mcp__dispatch-github__request_review`
   * on this list still reported seeing it in its toolbox.
   *
   * So the enforcement is {@link HarnessSessionSpec.toolGuard}, which runs as a
   * PreToolUse veto, fires for subagent calls too, and is not skipped under
   * `bypassPermissions`. Both are set from one resolved mode, so the catalogue
   * the model sees and the rule applied to it cannot disagree about intent —
   * only about how early the refusal lands.
   */
  allowedTools?: string[];
  disallowedTools?: string[];
  /** External MCP servers to attach, by name. */
  mcpServers: Record<string, McpServerConfig>;
  /**
   * Dispatch's own manager tools, in whichever form this harness asked for via
   * {@link HarnessCapabilities.managerTransport}. Absent means don't attach
   * them (a probe session, or a harness that couldn't be granted).
   */
  managerMcp?:
    /**
     * Server name (`dispatch-github`, …) → a live `McpServer` from
     * `@modelcontextprotocol/sdk`, not yet connected. Provider-neutral on
     * purpose: the adapter mounts it in whatever shape its runtime takes (the
     * Claude adapter wraps it as `{ type: "sdk", name, instance }`). Typed
     * `unknown` only because shared ships to the browser and cannot import
     * the MCP SDK.
     */
    | { transport: "in-process"; servers: Record<string, unknown> }
    /**
     * One bearer token for the whole session, and one endpoint per category —
     * the token is scoped to the CHAT, so splitting it per category would buy
     * nothing and multiply what a session has to keep alive.
     */
    | {
        transport: "http";
        urls: Record<string, string>;
        token: string;
        tokenEnvVar: string;
      };
  /** Skills to expose. */
  skills: HarnessSkillSpec[];
  /** Resume this prior session id instead of starting fresh. */
  resumeSessionId?: string;
  /** When forking, the item id to fork at (inclusive). */
  forkAtId?: string;
  /** True when `resumeSessionId` should be forked rather than continued. */
  fork?: boolean;
  /** Host-side tool veto; see {@link HarnessToolGuard}. */
  toolGuard?: HarnessToolGuard;
  /** Auto-compact when the window fills (default true). */
  autoCompact?: boolean;
  /**
   * A hint for a runtime whose own compaction trigger is a WINDOW size rather
   * than a token threshold: the user's "compaction window" from Settings, raw
   * (100k–1M), not a reserve. Claude Code's `autoCompactWindow` is such a
   * trigger, and its adapter combines this with {@link contextTokenLimit}; a
   * runtime with only a token threshold ignores it.
   */
  autoCompactWindow?: number;
  /**
   * Compact once the context passes this many tokens — the user's per-model
   * threshold, else the per-chat limit; absent means the model's own maximum.
   *
   * Hand it to the runtime's OWN trigger wherever there is one (Codex:
   * `model_auto_compact_token_limit`; Claude: an `autoCompactWindow` derived
   * from it). That trigger runs between requests inside a turn. The host also
   * compacts at turn end past the limit, but on its own that is not enough: a
   * long agentic turn never ends, and one ran from 100k to 720k without a
   * single check.
   *
   * Fixed for the session's life unless the session implements
   * {@link HarnessSession.setContextTokenLimit}; otherwise the host retires and
   * resumes the session when the limit moves.
   */
  contextTokenLimit?: number;
  /** Aborts the session. */
  abortSignal?: HostAbortSignal;
  /** The login account to run under; absent means the provider's default. */
  account?: HarnessAccount;
  /**
   * Extra environment for the runtime and every shell it starts, overlaid on
   * the inherited one (after `account.env`). Per chat — today, SSH_AUTH_SOCK
   * for the chat's own ssh-agent. Fixed at spawn: what changes later (a key
   * granted mid-turn) must be resolved behind a stable value, not by
   * re-reading this.
   *
   * A runtime that cannot honour it per session (Codex shares one app-server
   * per account) leaves it unset, and the chat's shells go without.
   */
  env?: Record<string, string>;
}

/** A message pushed into a live session. */
export interface HarnessInput {
  text: string;
  images?: ImageRef[];
  /** Steering priority, where the runtime honors one. */
  priority?: "now" | "next" | "later";
  /** Per-message effort override. */
  effort?: Effort;
}

/**
 * A small, stateless text request owned by a harness.
 *
 * This is deliberately separate from {@link HarnessSession}: incidental app
 * features such as chat titles need one answer, not a persisted/resumable
 * agent with project tools. Each provider can choose its economical model and
 * the native way to suppress settings, tools, and history.
 */
export interface HarnessTextRequest {
  prompt: string;
  /**
   * Lets an adapter choose a purpose-appropriate model and runtime posture.
   * Both are small, tool-less completions an economical model handles; a
   * commit message reads a staged diff, so it wants a little more output room.
   */
  purpose: "title" | "commit-message" | "summary";
  /**
   * A soft cap on the answer's length in tokens, for an adapter whose runtime
   * takes one. A hint, not a contract: adapters may ignore it.
   */
  maxOutput?: number;
  /** Wall-clock budget for the complete native request. */
  timeoutMs?: number;
  /** The login account to spend it on; absent means the provider's default. */
  account?: HarnessAccount;
}

/* -------------------------------------------------------------- session out */

/** The session handshake — emitted once the runtime is live. */
export interface HarnessInitEvent {
  type: "init";
  /** The runtime's own session id, persisted for later resume. */
  sessionId: string;
  model?: string;
  permissionMode?: string;
  tools?: unknown;
  mcpServers?: unknown;
  /** Context window in tokens, when the runtime states it up front. */
  contextWindow?: number;
}

/** A finalized assistant message. */
export interface HarnessAssistantEvent {
  type: "assistant";
  /** Correlates with any `delta` events that streamed it. */
  id: string;
  text: string;
  thinking?: string;
  model?: string;
  /** Runtime-native message uuid, for fork points. */
  uuid?: string;
  /** Set when this came from a subagent rather than the main loop. */
  parentToolUseId?: string | null;
  subagentType?: string;
  /** Effort the runtime actually ran this thread at, when it reports it. */
  effort?: Effort;
}

/** A token-level partial of an in-flight assistant message. */
export interface HarnessDeltaEvent {
  type: "delta";
  id: string;
  channel: "text" | "thinking";
  delta: string;
}

/** A tool call starting. */
export interface HarnessToolUseEvent {
  type: "tool-use";
  toolUseId: string;
  name: string;
  input: Record<string, unknown>;
  /** MCP server name when this is an `mcp__server__tool` call. */
  server?: string;
  parentToolUseId?: string | null;
  subagentType?: string;
  effort?: Effort;
  uuid?: string;
}

/** A tool call's outcome. */
export interface HarnessToolResultEvent {
  type: "tool-result";
  toolUseId: string;
  ok: boolean;
  /** Runtime-native content blocks; the broker persists images out of these. */
  content: unknown;
  parentToolUseId?: string | null;
  subagentType?: string;
}

/**
 * The agent is blocked on permission to run a tool.
 *
 * Answered with {@link HarnessSession.resolvePermission}. The adapter owns
 * whatever plumbing the answer needs (returning from `canUseTool`, replying to
 * a JSON-RPC request) — the broker only decides allow or deny.
 */
export interface HarnessPermissionEvent {
  type: "permission-request";
  requestId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** Why the runtime is asking, when it says. */
  reason?: string;
  /** Human-readable target ("src/app.ts", "git push"), when derivable. */
  target?: string;
  /**
   * The runtime's own wording for the card, when it supplies one — Claude's
   * bridge renders a full sentence ("Claude wants to read foo.txt"), a short
   * action ("Read file") and a subtitle. Better than anything the host can
   * rebuild from a tool name and its input, so the card uses them as given.
   */
  title?: string;
  displayName?: string;
  description?: string;
  /** The subagent run asking, or null/absent for the main loop. */
  parentToolUseId?: string | null;
}

/** One question in a {@link HarnessQuestionEvent}. */
export interface HarnessQuestion {
  id: string;
  header: string;
  question: string;
  multiSelect: boolean;
  /** Free-text is an accepted answer. */
  allowOther: boolean;
  options: { label: string; description?: string }[];
}

/** The agent is blocked on a structured question. */
export interface HarnessQuestionEvent {
  type: "question-request";
  requestId: string;
  questions: HarnessQuestion[];
  parentToolUseId?: string | null;
}

/** A backgrounded task settled (async subagent, backgrounded shell). */
export interface HarnessTaskNotificationEvent {
  type: "task-notification";
  taskId: string;
  toolUseId?: string;
  status: "completed" | "failed" | "stopped";
  summary?: string;
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
}

/** Rolling token accounting for the main loop. */
export interface HarnessUsageEvent {
  type: "usage";
  /** Tokens currently occupying the context window. */
  contextTokens?: number;
  /** Size of that window. */
  contextWindow?: number;
}

/** Something worth telling the user, outside the transcript's item flow. */
export interface HarnessNoticeEvent {
  type: "notice";
  level: "info" | "warn" | "error";
  text: string;
}

/**
 * A host policy rejected one tool call.
 *
 * Adapters report the runtime consequence rather than implementing product
 * recovery themselves. A runtime with a real pre-tool veto keeps the current
 * turn alive; a runtime that can only catch a command after it starts must end
 * that turn, and the broker immediately resumes it with a recovery directive.
 */
export interface HarnessGuardBlockedEvent {
  type: "guard-blocked";
  toolName: string;
  input: Record<string, unknown>;
  reason: string;
  continuation: "in-place" | "restart-turn";
}

/** The session compacted its context and continued. Emit ONCE per compaction, when done: it becomes a transcript row. */
export interface HarnessCompactedEvent {
  type: "compacted";
  /** "auto" for the runtime's own trigger, "manual" for a host-requested one. */
  trigger?: "auto" | "manual";
  /**
   * Context occupancy just before / after, when the runtime reports them. The
   * host falls back to its last reading for `preTokens`; a missing `postTokens`
   * is left to the next `usage` event rather than guessed.
   */
  preTokens?: number;
  postTokens?: number;
}

/** A turn finished, successfully or not. */
export interface HarnessTurnEndEvent {
  type: "turn-end";
  ok: boolean;
  /** Runtime subtype ("success", "error_max_turns", "interrupted", …). */
  subtype: string;
  /** Final assistant text / error message. */
  result?: string;
  numTurns?: number;
  durationMs?: number;
  costUsd?: number;
  /** Raw usage payload, persisted for the usage view. */
  usage?: unknown;
  /**
   * THIS TURN's tokens, normalised. The broker books them to the session's
   * current model unless {@link modelUsage} gives it a per-model split.
   */
  turnTokens?: TokenFigures;
  /**
   * Per-model counters, CUMULATIVE across the session (Claude's `modelUsage`,
   * which counts subagents on other models too). The broker diffs them against
   * the chat's stored baseline, like `costUsd`.
   */
  modelUsage?: Record<string, TokenFigures>;
  contextTokens?: number;
  contextWindow?: number;
  /** Set when this turn ended because the account ran out of budget. */
  limit?: HarnessLimitHit;
}

export type HarnessEvent =
  | HarnessInitEvent
  | HarnessAssistantEvent
  | HarnessDeltaEvent
  | HarnessToolUseEvent
  | HarnessToolResultEvent
  | HarnessPermissionEvent
  | HarnessQuestionEvent
  | HarnessTaskNotificationEvent
  | HarnessUsageEvent
  | HarnessNoticeEvent
  | HarnessGuardBlockedEvent
  | HarnessCompactedEvent
  | HarnessTurnEndEvent;

/* ------------------------------------------------------------------ answers */

/** Host answer to a {@link HarnessPermissionEvent}. */
export interface HarnessPermissionResolution {
  decision: "allow" | "deny";
  /** Replace the tool input on allow, where the runtime supports it. */
  updatedInput?: Record<string, unknown>;
  /** Deny reason / allow note. */
  message?: string;
}

/** Host answer to one question of a {@link HarnessQuestionEvent}. */
export interface HarnessQuestionAnswer {
  questionId: string;
  /** Chosen option labels, or free text when the human typed their own. */
  selected: string[];
  /** Extra notes the human attached. */
  notes?: string;
}

/* ------------------------------------------------------------------ session */

/**
 * A live session. Created by {@link Harness.createSession}; the runtime is not
 * spawned until the first {@link HarnessSession.send}, so opening a session is
 * cheap and a queued chat costs nothing.
 */
export interface HarnessSession {
  /**
   * The neutral event stream. Ends when the session is done or disposed.
   *
   * THROWS when the RUNTIME died — the process exited, the transport broke,
   * it would not start — as opposed to a turn failing inside a live runtime.
   * The two are different states for the human: a failed turn leaves a chat
   * that can take the next message, a dead runtime leaves one in `error` with
   * the runtime's own last words. Reporting a crash as `turn-end{ok:false}`
   * and then ending the stream settled it as a failed turn followed by a
   * clean "Session ended", which hid the stderr tail that said why.
   */
  events: AsyncIterable<HarnessEvent>;
  /** Queue a message. Starts the runtime on first call. */
  send(input: HarnessInput): void;
  /** How many queued messages the runtime has not consumed yet. */
  pending(): number;
  /** Stop the current turn but keep the session alive. */
  interrupt(): Promise<void>;
  /** Called before {@link interrupt} when a person stops the turn: forget the {@link pending} messages. */
  dropPending?(): void;
  /**
   * Switch posture mid-session, where supported.
   *
   * `policy` is the newly resolved mode's tool gate, passed because a mode
   * switch can change it and the spec's copy was fixed at construction. Most
   * adapters ignore it — the host guard is the enforcement. ACP does not have
   * that luxury: its only interception point is the agent's own permission
   * request, so it has to know whether to keep asking for one.
   */
  setPermissionMode(mode: PermissionMode, policy?: HarnessToolPolicy): Promise<void>;
  /** Switch model mid-session, where supported. */
  setModel(model: string): Promise<void>;
  /** Switch effort mid-session. */
  setEffort(effort: Effort): Promise<void>;
  /**
   * Compact the context in place, where supported. `focus` is what the summary
   * must keep (the task, open decisions, paths still needed) — Claude takes it
   * as `/compact <focus>`; Codex has no argument on `thread/compact/start`, so
   * the adapter injects it as a user note the summarizer reads.
   */
  compact(focus?: string): Promise<void>;
  /**
   * Clear the model's context IN PLACE, keeping the session — Claude's
   * `/clear`. Optional: without it the host retires the native session and the
   * next message starts a fresh one, which is the same outcome for a runtime
   * that has no in-band clear and a needless respawn for one that does.
   * Under {@link HarnessCapabilities.controlTurns} it runs as a turn.
   */
  clear?(): Promise<void>;
  /**
   * Replace some of the session's EXTERNAL MCP server definitions in place —
   * the ones whose `${secret:…}` changed — without restarting the chat. Merged
   * over the servers the session started with; Dispatch's own servers are kept.
   * Optional: a runtime that can't swap servers mid-session simply lacks it,
   * and the change applies from the chat's next session instead.
   */
  updateMcpServers?(servers: Record<string, McpServerConfig>): Promise<void>;
  /**
   * Move {@link HarnessSessionSpec.contextTokenLimit} (and the
   * {@link HarnessSessionSpec.autoCompactWindow} hint) on a live session — a
   * model switch or a Settings edit changed the threshold. Optional.
   *
   * No runtime Dispatch ships can move its trigger live (Codex's
   * `thread/settings/update` has no such field; Claude accepts
   * `applyFlagSettings({ autoCompactWindow })` and changes nothing). What an
   * adapter CAN do is resolve when the move changes nothing its runtime would
   * notice — two limits Claude clamps to the same window — so the host does not
   * respawn for it. Absent or rejecting, the host retires the idle session and
   * resumes it with the new values before the next message.
   */
  setContextTokenLimit?(limit: number | undefined, autoCompactWindow?: number): Promise<void>;
  /** Answer a pending permission request. */
  resolvePermission(requestId: string, resolution: HarnessPermissionResolution): void;
  /** Answer a pending question. */
  resolveQuestion(requestId: string, answers: HarnessQuestionAnswer[]): void;
  /** The context window of the model currently running, when knowable. */
  contextWindow(): Promise<number | undefined>;
  /**
   * The runtime's own account of what fills the window right now — total,
   * window and a per-category breakdown — for the meter's detail view.
   *
   * Optional: absent, the host shows the two totals it tracks itself. An
   * adapter that has it should also keep the meter's denominator current on its
   * own (a `usage` event carrying `contextWindow`) after the session starts and
   * after a model switch, since only it can ask.
   */
  contextUsage?(): Promise<ContextUsage | undefined>;
  /**
   * Every `/` command this runtime accepts — built-ins, plugin commands and the
   * skills it discovered — for the composer's command menu.
   *
   * Only a LIVE session can answer, which is exactly why the answer is worth
   * caching: a brand-new chat has no session yet, and the built-in list does not
   * vary by project. Optional because a harness may have no such concept; a
   * missing implementation means the menu shows only what Dispatch can derive
   * from disk (see `slash-commands.ts`).
   */
  slashCommands?(): Promise<SlashCommandInfo[]>;
  /**
   * Pid of this session's runtime subprocess, when the harness spawns one it
   * can name: the ROOT of the chat's process tree. Absent for Codex, whose chats
   * share ONE `app-server`, so its pid would give one chat everyone's tree.
   */
  pid?(): number | undefined;
  /** What runs on in it between turns (a background command, a subagent), in a few words each. Ends with the runtime. */
  backgroundTasks?(): readonly string[];
  /** MCP servers the runtime loaded from the user's own settings, to name their processes by. */
  mcpCommands?(): readonly McpCommand[];
  /**
   * Tear the runtime down and end the event stream.
   *
   * Must: settle every pending ask with a denial (a runtime blocked on one
   * never exits), end this session's process — or release its share of a
   * shared one — and end `events` without throwing.
   *
   * Need not: cancel Dispatch's own tool calls in flight. The host owns
   * {@link HarnessSessionSpec.abortSignal} and aborts it itself on stop, fork
   * and retirement, which is what ends a `wait` or `wait_for_chat` blocked
   * inside the manager MCP.
   */
  dispose(): Promise<void>;
}

/* ------------------------------------------------------------------ harness */

/** Where a harness's executable came from, for the boot log. */
export interface HarnessRuntimeInfo {
  kind: HarnessKind;
  /** Path we spawn, or undefined when the runtime is bundled/in-process. */
  path?: string;
  version?: string;
  source: "override" | "installed" | "bundled" | "missing";
  /** False when the runtime isn't installed — the UI greys the option out. */
  available: boolean;
}

/** What a running {@link Harness.startLogin} has to show the human so far. */
export interface HarnessLoginProgress {
  /** The page to sign in on, once the CLI has printed it. */
  url?: string;
  /** A code the human types INTO that page (device-code flows). */
  userCode?: string;
  /** The CLI is waiting for a code pasted back from that page. */
  awaitingCode?: boolean;
  /** A provider-specific caveat worth showing next to the link. Plain text. */
  hint?: string;
}

/** A sign-in in progress, owned by the provider that started it. */
export interface HarnessLoginFlow {
  /** Called whenever the progress changes. Returns an unsubscribe. */
  onProgress(cb: (progress: HarnessLoginProgress) => void): () => void;
  /** Relay a pasted code to the CLI. Absent when the flow never asks for one. */
  submitCode?(code: string): void;
  /** Abandon it — kill the CLI. `done` then settles `{ ok: false }`. */
  cancel(): void;
  /** Settles when the CLI exits. Never rejects. */
  done: Promise<{ ok: boolean; error?: string }>;
}

/** One agent runtime Dispatch can drive. */
export interface Harness {
  readonly kind: HarnessKind;
  readonly capabilities: HarnessCapabilities;
  /** Runtime resolution, for the boot log and the settings pane. */
  runtime(): HarnessRuntimeInfo;
  /**
   * Is the runtime logged in, for the setup card. `exe` is the resolved
   * executable and `env` already carries the default account's overlay.
   *
   * Optional, and absent means "not checked" — for every provider, Claude
   * included. The host used to switch on the provider id here, so every
   * provider it did not know fell through to `claude auth status`.
   * Never throws: an unrunnable binary is `checked: false`.
   */
  probeLogin?(exe: string, env: Readonly<Record<string, string | undefined>>): Promise<RuntimeLoginStatus>;
  /**
   * Start the runtime's OWN sign-in for one account, so Settings → Accounts can
   * offer "Log in" instead of telling the user to go and find a terminal and
   * get `CLAUDE_CONFIG_DIR` quoted right. `exe`/`env` are as for
   * {@link probeLogin}, with the account's overlay already applied.
   *
   * The provider drives its real CLI (`claude auth login`, `codex login`); the
   * host never sees a credential, only the sign-in URL and, for a paste-code
   * flow, a one-time code it relays to the CLI's stdin. Optional: a provider
   * with no login (goose) leaves it out and the button is not offered.
   */
  startLogin?(exe: string, env: Readonly<Record<string, string | undefined>>): HarnessLoginFlow;
  /**
   * Models for the picker. Never throws — degrades to a static list. Per
   * account, because which models a login may use is a fact about its plan.
   */
  listModels(opts?: { refresh?: boolean; account?: HarnessAccount }): Promise<ModelOption[]>;
  /**
   * The context window the model will ACTUALLY be served, in tokens.
   *
   * Optional because only a provider that can ask gets to answer. It exists
   * because the number a runtime volunteers can be fiction: goose reports
   * `size: 128000` in every `usage_update` regardless of the model, while the
   * Ollama behind it was serving 32768 — so the meter showed plenty of room
   * right up until the request was rejected outright.
   *
   * Worth knowing BEFORE the session starts, not just for the meter: what
   * Dispatch attaches has a token price, and on a small window the bundled
   * browser servers alone are a third of it.
   */
  contextWindow?(opts?: { model?: string; account?: HarnessAccount }): Promise<number | undefined>;
  /**
   * Every picker model's window at once, keyed by `ModelOption.value`, for the
   * settings pane's per-model compact sliders. Separate from
   * {@link contextWindow} because the broker awaits that one at session start,
   * and Claude's answer here costs a probe step per model (tens of seconds
   * cold). Ids the runtime can't size are absent — never a guess.
   */
  contextWindows?(opts?: {
    account?: HarnessAccount;
    refresh?: boolean;
  }): Promise<Record<string, number>>;
  /**
   * Account usage state, or null when this harness can't report it. Only
   * consulted when `capabilities.usageLimits` is true — a provider without it
   * gets no meter, never another provider's.
   *
   * A `fresh` read that fails throws; an error carrying a numeric `retryAt`
   * (epoch ms) tells the host's sampler not to ask again before then — how a
   * rate-limited endpoint's cooldown survives a scheduler that doesn't know it.
   */
  readLimits(account?: HarnessAccount, opts?: HarnessLimitReadOpts): Promise<HarnessLimits | null>;
  /**
   * Spend one of the account's early resets now. Optional: a runtime whose
   * resets only its own client can spend leaves it
   * out, and its grants are not marked `spendable`. `grantId` names a specific
   * grant; absent lets the provider pick the next one. Throws when the runtime
   * can't be reached — an outcome is only returned when the provider answered.
   */
  spendReset?(account?: HarnessAccount, opts?: { grantId?: string }): Promise<ResetSpendOutcome>;
  /**
   * Limits the runtime volunteers without being asked (Codex pushes
   * `account/rateLimits/updated` after every turn). Free, fresher readings for
   * the limit history. Optional: absent means the runtime only answers polls.
   */
  onLimits?(listener: (subscriptionId: string | undefined, limits: HarnessLimits) => void): () => void;
  /**
   * Carry a native session from one account of this provider to another, so a
   * chat switching accounts resumes with its context instead of a transcript
   * handoff. Resolves false when it can't (no session file, unsupported); the
   * broker then falls back to the handoff. Optional: absent means "can't".
   */
  transferSession?(
    sessionId: string,
    from: HarnessAccount,
    to: HarnessAccount,
  ): Promise<boolean>;
  /** Run a stateless one-shot text request without opening a chat session. */
  generateText(request: HarnessTextRequest): Promise<string>;
  /** Open a session (lazily — nothing spawns until the first send). */
  createSession(spec: HarnessSessionSpec): HarnessSession;
  /** Release any shared process this harness holds. */
  dispose?(): Promise<void>;
}
