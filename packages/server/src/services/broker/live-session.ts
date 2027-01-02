/**
 * The shape of one live session and of what flows through it: the send options,
 * the outbox, the scheduler queue's entries, and the setup every provider's
 * session spec is built from. Types only.
 */
import type {
  ChatInterruption,
  SentContext,
  Project,
  PermissionMode,
  Effort,
  ChatStatus,
  MessagePart,
  ImageRef,
  PeerSender,
  ChannelSender,
  SendMode,
  McpServerConfig,
  ResolvedWorkflow,
  WorkflowExemption,
  HarnessKind,
  QueueEntryKind,
} from "@dispatch/shared";
import type { MetricEvent } from "@dispatch/shared";
import type { MemoryService } from "../memory.js";
import type { ActivityTracker } from "../metrics-activity.js";
import type { AgentCwdTracker } from "../agent-cwd.js";
import type {
  HarnessAccount,
  HarnessGuardBlockedEvent,
  HarnessSession,
  HarnessAgentSpec,
  HarnessSkillSpec,
} from "../../harness/types.js";
import type { ManagerMcpGrant } from "../mcp/manager-http.js";
import type { ManagerMcpContext } from "../mcp/manager-mcp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PendingPermission, ManagerCardTool } from "./cards.js";
import type { UsageBaseline } from "./usage-ledger.js";

/** Steering priority, forwarded to the runtime as `HarnessInput.priority`. */
export type MessagePriority = "now" | "next" | "later";

/** Options for a single user/steering message. */
/** A send parked by {@link SessionBroker.sendMessage} until the turn settles. */
interface HeldSend {
  text: string;
  opts: SendOptions;
}

export interface SendOptions {
  priority?: MessagePriority;
  images?: ImageRef[];
  /**
   * The chat that sent this, when the sender is another AGENT (`chat_send` /
   * `chat_ask`). Stamps the emitted row `origin: "peer"` so the transcript can
   * say who it came from — a peer message must arrive as a `user` turn, which
   * is the only input channel a session has, so unattributed it is
   * indistinguishable from something the human typed.
   */
  peer?: PeerSender;
  /**
   * The INTEGRATION that sent this — a bot behind a token on the REST surface
   * or the external MCP mount, a plugin's `ctx.chats.send`. Stamps the row
   * `origin: "channel"` for the same reason `peer` stamps `"peer"`: the words
   * came from outside, and the human in the app may never have seen them.
   */
  channel?: ChannelSender;
  /** Per-message effort override (also updates the chat's effort going forward). */
  effort?: Effort;
  /**
   * Authorship breakdown for a COMPOSED message (a launched task's briefing plus
   * the human's own words). Callers build `text` and `parts` from the same parts
   * via `composeMessageText`, and the transcript renders these instead of one
   * undifferentiated wall attributed to the human.
   */
  parts?: MessagePart[];
  /**
   * Leave the chat's open question cards alone. An ordinary send dismisses them
   * (the human replying instead of answering IS a dismissal), but a message
   * Dispatch sends on the human's behalf for ONE card must not silently answer
   * a different one "declined".
   */
  keepPendingQuestions?: boolean;
  /**
   * What this send does to a turn already in flight — see {@link SendMode}.
   * Absent (and every non-human caller) means `steer`, the only behaviour that
   * existed before the field. Ignored unless a turn is actually live.
   */
  sendMode?: SendMode;
  /**
   * The composer's id for this send, stamped on the user row so the sending tab
   * can replace its pending ghost with it. Survives a parked send (it rides in
   * `opts`), so a queued message's row still matches when it finally lands.
   */
  clientId?: string;
}

/** Read-only view of a session for callers/tests. */
/** One mid-flight session, as {@link SessionBroker.interruptionSnapshot} reports it. */
export interface InterruptionSnapshot {
  chatId: string;
  status: ChatStatus;
  pending: NonNullable<ChatInterruption["pending"]>;
  clearContext?: boolean;
}

export interface SessionView {
  chatId: string;
  projectId: string;
  status: ChatStatus;
  modeId: string;
  effort: Effort;
  agentId?: string;
  personaId?: string;
  sessionId?: string;
  /** What the session runs as: the pick or the inherited default, else what the runtime reported. */
  model?: string;
  started: boolean;
  /** The provider it runs on. */
  harness: HarnessKind | undefined;
  /** It has a turn under way, blocked on somebody or not. */
  working: boolean;
  /** The MCP servers it was started with, by name. */
  mcpServers: string[];
  /** What runs on in its runtime between turns. */
  background: readonly string[];
  pendingPermissionIds: string[];
}

/**
 * What a memory lookup surfaced for one turn: the `<system-reminder>` block for
 * the model, plus which memories went in whole vs. as one-liners (that split is
 * what the transcript's context label reports). Derived from the service so the
 * two can't drift.
 */
export type SurfacedMemory = NonNullable<Awaited<ReturnType<MemoryService["surfaceFor"]>>>;

export interface OutboxItem {
  id: string;
  text: string;
  /** Original refs (persisted on the transcript row, kept small). */
  images?: ImageRef[];
  /**
   * Auto-surfaced project-memory context (a `<system-reminder>` block) prepended
   * to the SDK message ONLY — never emitted on the visible transcript row. Set
   * when the turn's text matched relevant, not-yet-surfaced memories.
   */
  memoryContext?: string;
  /**
   * Who sent this, when another CHAT did — a `<system-reminder>` block prepended
   * to the SDK message only, exactly like `memoryContext` above.
   *
   * Not merely nice-to-have: the receiving session never sees the transcript
   * row, so without this a peer message arrives as a bare `user` turn that is
   * indistinguishable from the human's own, and `chat_ask` cannot work at all —
   * the `askId` would live only on the row, leaving the asked chat nothing to
   * pass to `chat_reply` and every ask running to its timeout.
   */
  peerContext?: string;
  /** The chat's terminal location changed since its last message. See `Chat.terminalMoved`. */
  moveContext?: string;
  /**
   * The sending chat, kept alongside `peerContext` so an item that outlives its
   * live session can be REBUILT rather than replayed as anonymous text.
   * `peerContext` is a rendered string; this is the structured original.
   */
  peer?: PeerSender;
  /** The sending integration, the structured original of its reminder. */
  channel?: ChannelSender;
  /**
   * The authorship breakdown the CALLER gave, for the same rebuild. Not the
   * row's `parts`: those also carry surfaced memories and attribution, which a
   * replay works out again and would otherwise show twice.
   */
  parts?: MessagePart[];
  /**
   * Where the human's uploaded NON-image attachments landed on disk, appended
   * after the text. Images become image blocks; a PDF or a log cannot, and an
   * attachment the model is never told about is one it silently ignores — so
   * the agent gets the absolute path and reads the file with its own tools.
   */
  fileContext?: string;
  /**
   * Pushed by the BROKER, not by anybody: `/compact` and `/clear` ride the same
   * outbox as real messages, and sit there for as long as a turn is running.
   *
   * Nothing may replay one. They are button presses, not turns — they never
   * appear in the transcript, and re-sending `/clear` on resume would wipe the
   * context of the session that resume just rebuilt, which is the one thing the
   * whole feature exists to preserve.
   */
  control?: boolean;
  /**
   * Which control a `control` item is, for a harness that takes it as a call
   * rather than as text (`compact()` / `clear()` under `controlTurns`). `text`
   * still carries the slash command, for the loop that types it.
   */
  command?: { kind: "compact"; focus?: string } | { kind: "clear" };
  priority: MessagePriority;
}

/**
 * The neutral half of a session's setup — what {@link SessionBroker.buildOptions}
 * assembles from the chat, its project and its mode, and every provider's
 * {@link HarnessSessionSpec} is built from.
 */
export interface SessionSetup {
  cwd?: string;
  permissionMode: PermissionMode;
  /** Every Dispatch-authored block for the system prompt, in order, joined. */
  append: string;
  /** The custom agent the main thread runs as, when the chat selected one. */
  agent?: HarnessAgentSpec;
  /** Declared MCP servers. Dispatch's own are on `session.managerMcp`. */
  mcpServers: Record<string, McpServerConfig>;
}

/**
 * One parked chat. Two kinds, because the cap is crossed at two points:
 *
 *  - `start`: a message that cannot OPEN its turn yet — the shape the queue has
 *    always held.
 *  - `resume`: a turn that is already open, blocked on a tool whose answer has
 *    arrived, and must re-acquire a slot before that answer is handed to the
 *    model. Without this entry a blocked chat released its slot on the way out
 *    and took none on the way back, and the running set ratcheted past the cap
 *    by one chat per block/unblock cycle — nine chats working under a cap of
 *    four, on a project where every chat cycles through `watch_pr` several
 *    times per PR.
 */
export interface QueueEntry {
  chatId: string;
  kind: QueueEntryKind;
  /** When it joined. FIFO within a tier. */
  since: number;
  /**
   * A resume whose wait a HUMAN ended — a permission, a question, a review
   * card, a steer. Tier 0: they already waited for the agent once, and making
   * them wait again for a slot would be the old deadlock in a new coat.
   */
  human: boolean;
  /**
   * Resume only: hands the held answer(s) back to the model. ONE entry per
   * chat, however many blocking calls returned while it was parked — a second
   * `acquireSlot` joins this entry's wait rather than queueing a second one.
   * Two entries for one chat wedged it: the first grant's reservation filled
   * the cap, the second entry could never be granted, and the reservation
   * could never be spent because the second call's span kept the chat
   * un-occupied.
   */
  grant?: () => void;
}

export interface LiveSession {
  chatId: string;
  projectId: string;
  project: Project | null;
  worktreeCwd?: string;
  /**
   * The EFFECTIVE mode — the chat's pin when it has one, else whatever the
   * project → app → built-in chain says as of the last `refreshInheritedPosture`.
   * Readers below never need to know which; `pins` does.
   */
  modeId: string;
  agentId?: string;
  personaId?: string;
  personaChange?: Promise<void>;
  /** The effective effort, on the same terms as {@link modeId}. */
  effort: Effort;
  /**
   * What the chat ROW pins, as distinct from what the session runs at. A field
   * absent here is inherited live: it is re-resolved through
   * `resolveChatPosture` every time a session is built, so a project manifest
   * edit or a changed app default reaches the next turn of an unpinned chat
   * without anybody touching the chat. Set by `setMode`/`setEffort`/`setModel`
   * (`null` clears one), never by the inherited chain.
   */
  pins: { modeId?: string; effort?: Effort; model?: string };
  /**
   * The chat's provider, exactly as the row names it. Never rewritten to
   * another provider by anything but an explicit `setHarness`: when this one
   * cannot run, the turn is refused and the chat says so (#426). Undefined
   * only for a row that names none, which the store backfill makes a
   * hand-edited row rather than a legacy one.
   */
  harnessKind: HarnessKind | undefined;
  /** The declared MCP servers its runtime was started with. */
  mcpNames?: string[];
  /** The chat's pinned subscription id, as of this session's creation. */
  subscriptionId?: string;
  /**
   * The login account this session was last BUILT with — resolved in
   * `buildOptions`, so the harness spec and the Claude env agree on it.
   */
  account?: HarnessAccount;
  /**
   * Effort the session's own agent definition pins, when it pins one. The main
   * loop then runs at THIS level rather than `effort` (which stays the chat's
   * pick and the level every un-pinned subagent inherits).
   */
  agentEffort?: Effort;
  /**
   * tool_use id → the thread that issued it (`MAIN_THREAD` or the spawning Task's
   * id). The hook only knows the tool call it is gating, so this is the thread
   * back from that to the run whose effort it just reported.
   */
  threadOfTool: Map<string, string>;
  /** Tool-use id to the turn that opened it; late results must not revive a settled turn. */
  toolTurn: Map<string, number>;
  /** Tool-use ids of in-flight `ask_user` / `request_human_review` calls (see {@link ManagerCardCall}). */
  cardCalls: Map<string, ManagerCardTool>;
  /** Guard hits whose runtime had to interrupt; consumed by the matching turn end. */
  guardRecoveries: HarnessGuardBlockedEvent[];
  /** A user-facing Stop is awaiting its terminal event and must win over guard recovery. */
  explicitInterruptPending: boolean;
  /** True only until this turn's terminal event starts being handled. */
  turnOpen: boolean;
  /** An interrupt went out with only background subagents running; cleared when the next turn opens. */
  stoppingSubagents?: boolean;
  /**
   * Where each thread is working on disk, and the guard that keeps a subagent
   * out of another task's worktree. Created on the first turn and kept for the
   * life of the session — a background subagent outlives the turn that spawned
   * it, which is precisely how the 2026-08-07 stray writes happened (see
   * `agent-cwd.ts`).
   */
  cwdTracker?: AgentCwdTracker;
  sessionId?: string;
  /**
   * The project's resolved workflow contract, plus what `buildOptions` learned
   * about where this session's cwd actually IS. Stamped once per turn (in
   * `buildOptions`) and read by the permission guard, so the rules injected into
   * the prompt and the rules enforced on tool calls can never disagree.
   */
  workflow?: ResolvedWorkflow;
  /**
   * The tool gating the selected MODE imposes, stamped alongside `workflow` in
   * `buildOptions` and read by the same guard.
   *
   * Both halves are handed to the runtime as well (`HarnessSessionSpec`), where
   * they thin the tool catalogue. This copy is the ENFORCEMENT: the runtime's
   * gating is advisory from Dispatch's side (a harness may not implement it, it
   * demonstrably does not cover MCP tools — a global chat still reported seeing
   * `mcp__dispatch-github__request_review` in its toolbox with that name on the
   * list — and a subagent definition can re-widen its own). The guard runs as a
   * PreToolUse veto, fires for subagent calls, and is not skipped under
   * `bypassPermissions`. For the posture that makes a project-less chat safe,
   * advisory is not enough.
   */
  modeName?: string;
  allowedTools?: string[];
  deniedTools?: string[];
  /**
   * The selected mode's prompt-free additions, and whether it is a planning
   * posture — the two mode-dependent inputs to `isAutoAllowed`. Stamped with
   * the gate above so a mode switch moves all of them together.
   */
  modeAutoAllow?: string[];
  planning?: boolean;
  /** The protected trunk for this project (`defaultBranch`, default "main"). */
  trunk?: string;
  /** The folder the session starts in: its worktree, else the project's checkout. New terminals open here. */
  startCwd?: string;
  /** Branch at the session cwd, or null when detached / unknown. */
  branch?: string | null;
  /** True when the session cwd is a linked worktree rather than the checkout. */
  inWorktree?: boolean;
  /**
   * Human-approved lifts of the workflow guard, for THIS CHAT (see
   * `mcp__dispatch-confirm__request_exemption`).
   *
   * In-memory on the live session, deliberately: it is not on the Chat record,
   * not in project config, and not in app settings, so it cannot leak into
   * another chat and cannot outlive the incident that justified it. A stop, a
   * fork or a server restart clears it — which is the correct direction, because
   * the failure mode this whole feature exists to avoid is a one-off escape
   * quietly becoming the permanent rule.
   */
  exemptions: WorkflowExemption[];
  /** Model the SDK reported for the live session (display only). */
  model?: string;
  /**
   * The effective model to REQUEST — the chat's pin, else the inherited one —
   * as `options.model` on new/resumed queries. Undefined leaves the runtime to
   * its own default. See {@link pins} for which of the two this is.
   */
  modelOverride?: string;
  status: ChatStatus;
  /**
   * A `watch_pr` this turn reached a terminal PR state (merged/closed). Sticky
   * until the next user message resets it, so the chat's dot can read green
   * ("PR done") once the agent settles back to idle. Purely a display signal.
   */
  prWatchSettled?: boolean;
  started: boolean;
  /**
   * The start under way: a new object for each one, dropped by whatever calls it
   * off (`stop`, `fork`, `interrupt`). A start waits several times before it has
   * a process, and asks after each wait whether it is still wanted. `started`
   * cannot say: the next start sets it true again.
   */
  startToken?: object;
  harnessSession?: HarnessSession;
  managerGrant?: ManagerMcpGrant;
  /**
   * Dispatch's own tool servers as the last `buildOptions` built them, and the
   * live context they close over. Kept here, typed, for the harness path: an
   * in-process adapter mounts `servers`, an HTTP one needs `context` for its
   * grant. Both used to be fished back off Claude-SDK config objects through a
   * hidden symbol, which tied every provider to the Claude SDK (#423).
   */
  managerMcp?: { context: ManagerMcpContext; servers: Record<string, McpServer> };
  abortController?: AbortController;
  runLoop?: Promise<void>;
  outbox: OutboxItem[];
  /**
   * Human sends DELIBERATELY withheld until this turn settles — a
   * `sendMode: "queue"`, or the second half of an `"interrupt"`.
   *
   * The request is parked, NOT the prepared message: a flush re-enters
   * `sendMessage` with the mode dropped, so the user row, the memory block, the
   * image resolution and the inherited posture are all computed against the turn
   * the message actually joins rather than the one it was typed over.
   *
   * DURABILITY LIMIT, stated rather than discovered: these live only here and
   * are LOST if the server restarts before the turn settles. Same limit the peer
   * messenger's `held` map has, for the same reason.
   */
  pendingSends: HeldSend[];
  /**
   * How many {@link SessionBroker.flushPendingSends} batches are still being
   * delivered.
   *
   * Exists because `pendingSends` goes EMPTY the instant the flush starts, while
   * the turn it is about to open is still several awaits away (posture refresh,
   * rules lookup, the user row). So between turn-end and the next `running`,
   * both the status and the queue read "nothing happening here" — which is
   * exactly the window `hasPendingWork` has to answer `true` for.
   *
   * A COUNT rather than a flag, because batches overlap: a later message in one
   * batch can still be in `sendMessage` preparation when an earlier message's
   * turn ends, and that turn end starts a second batch. With a boolean,
   * whichever batch finished first cleared it for both and `hasPendingWork`
   * went quiet with a send still in flight.
   */
  flushingSends?: number;
  /**
   * Who to tell when a STEERING message lands. The manager MCP's blocking
   * waits (`watch_pr`, `wait_for_chat`, …) register here so the message ends
   * the wait rather than sitting behind it — see `ManagerMcpContext.onSteer`.
   * Per-session rather than a bus event so a listener can never hear another
   * chat's steer.
   */
  steerListeners: Set<() => void>;
  /**
   * A slot granted to a RESUME that the tracker has not yet seen used. The
   * held tool answer reaches the model asynchronously, and until its next
   * `generating` span the tracker still reads the chat as blocked — so without
   * this, `drainQueue` would hand the same slot to a second chat in the gap,
   * which is exactly the burst the resume queue exists to end. Cleared the
   * moment the tracker reports the chat occupied, or when the turn ends.
   */
  slotReserved?: boolean;
  /**
   * This chat was admitted PAST the cap on a slot lent by a blocked waiter (see
   * `admission`). Stamped at admission, not derived: a dependent that happened
   * to get an ordinary free slot must not be credited as lent, or the pair
   * would be credited twice — once for the waiter's slot already released
   * under #258, once here — and a cold start would be admitted on the
   * difference. Cleared the moment the chat stops holding a slot.
   */
  onLentSlot?: boolean;
  /**
   * What this chat's open blocking calls are parked ON, by count (a subagent
   * can hold a second wait). Declared by `watch_pr`, `wait_for_chat` and
   * `chat_ask`; read by {@link SlotRules.tierOf} so the chat they wait on
   * is admitted ahead of unrelated work — admitting it frees two chats, not one.
   */
  waitingOn: { chats: Map<string, number>; prs: Map<number, number> };
  /** `Chat.reviewOf`, so a reviewer can be matched to the shipper watching its PR. */
  reviewOf?: string;
  pendingPermissions: Map<string, PendingPermission>;
  /**
   * Id shared by the in-flight MAIN-LOOP assistant message's token chunks AND
   * its finalized transcript row. Allocated when the message's stream begins
   * (`message_start` / first delta), consumed + cleared when its finalized
   * `assistant` row is emitted, so the client swaps the streaming buffer for
   * the persisted row in place (no duplicate).
   *
   * Deliberately main-loop-only: subagents run CONCURRENTLY (with the main loop
   * and each other) and their partials interleave, so sharing this single slot
   * with them would let a subagent `message_start` clobber the main loop's id
   * and orphan its buffer as a stuck ●●● StreamingRow. The stream_event handler
   * skips subagent partials, and subagent finalize never touches this slot.
   */
  streamAssistantId?: string;
  /**
   * Context-window occupancy (tokens) of the most recent MAIN-LOOP request this
   * turn — the last top-level assistant message's own `usage` (input + cache +
   * output), NOT the cumulative session usage on the result. Stamped onto the
   * `result` row so the composer's context meter reflects "how full is the
   * window right now", which is what auto-compaction watches.
   */
  lastContextTokens?: number;
  /**
   * The `lastContextTokens` reading the broker last auto-compacted at. The
   * compaction is itself a turn, and its turn end runs the threshold check
   * again; when it changes nothing (the CLI answering "Not enough messages to
   * compact") the reading is unchanged, still past the limit, and it fired
   * again — thousands of times in one chat, 0.1s apart. Only a NEW reading
   * may trigger another attempt.
   */
  autoCompactedAt?: number;
  /**
   * The `autoCompactWindow` this Claude query was spawned with, so the next
   * message can tell when a model switch or Settings edit has moved the
   * threshold out from under it. See `refreshContextLimit`.
   */
  compactWindow?: number;
  /**
   * The threshold this session was spawned to enforce, on every provider.
   * Compared before each message (`refreshContextLimit`), and the meter's
   * denominator (`meterWindow`): the runtime reports the model's window (258k
   * on Codex) or Claude's derived one (133k for a 100k limit), numbers nobody
   * typed — the meter reads "99k / 100k" right before the drop instead.
   */
  compactLimit?: number;
  /**
   * The raw Settings compaction window a HARNESS session was spawned with
   * (`HarnessSessionSpec.autoCompactWindow`), compared beside `compactLimit`:
   * on a window-triggered runtime, editing it moves the trigger as surely as
   * a new limit does.
   */
  compactWindowHint?: number;
  /**
   * The model's context-window size (tokens) for this session, learned from the
   * SDK's `getContextUsage()` control (`maxTokens`) at init and after a model
   * switch. Stamped onto each `result` row so the composer meter divides by the
   * correct window — the 1M variant reports 1M here, a 200k model reports 200k —
   * instead of a hardcoded constant. Undefined until the first refresh lands.
   */
  contextWindow?: number;
  /** What the next turn's cost and tokens are measured against. `UsageLedger`'s alone. */
  usageBaseline: UsageBaseline;
  /** The held messages last written to disk, by id. `HeldMessages`'s alone. */
  heldKey?: string;
  /** Per-session serialized transcript write chain. */
  writeChain: Promise<void>;
  turn: number;
  idleAttentionId?: string;
  /**
   * When this session last went idle, or undefined while it is doing anything.
   *
   * Only the idle sweep reads it. Deliberately NOT `chat.updatedAt`: that moves
   * for reasons unrelated to the subprocess (a rename, a PR-watch flag), so a
   * chat could be kept resident by a metadata write nobody would call activity.
   */
  idleSince?: number;
  stopping: boolean;
  /** Teardown is a provider migration; settle quietly instead of as session done. */
  switching?: boolean;
  /** With `switching`: its runtime goes while it is parked behind a pause, where it stays. */
  staysQueued?: boolean;
  /** Teardown is not the chat's doing: settle as an error with this reason, and hear nothing more from the runtime. */
  endingWith?: Error;
  /**
   * A mode switch changed the tool policy, or the terminal location moved,
   * while a turn was in flight, so the runtime's tool catalogue is stale and owes a restart. Drained when the turn
   * settles — see `setMode`, which cannot do it on the spot without deadlocking
   * against its own caller.
   */
  pendingPolicyRestart?: boolean;
  /** One-shot resume/fork config consumed at the next query start. */
  resumeSessionId?: string;
  forkAtUuid?: string;
  fork: boolean;
  /** A `/clear` was handed to the runtime, and no turn has ended since: it has not run it yet, or not finished. */
  clearing?: boolean;
  /** Set while the runtime opens its conversation: what a Stop takes back from it. See `broker/cold-start.ts`. */
  opening?: Pick<LiveSession, "resumeSessionId" | "forkAtUuid" | "fork"> & { sent: OutboxItem[] };
  /** Skill dirs materialized into `<cwd>/.claude/skills/` for this query (the
   *  ones WE created), removed on teardown so a repo-owned skill is never touched. */
  materializedSkillDirs?: string[];
  /**
   * Every skill this session exposes, wherever its directory came from — ours
   * or the repo's own copy of the same name. Kept apart from
   * `materializedSkillDirs`, which is only what WE must clean up: a session
   * whose skills the repo already ships has nothing to clean and still has
   * skills to enable.
   */
  exposedSkills?: HarnessSkillSpec[];
  /**
   * Names of project memories already auto-surfaced into this session, so a
   * relevant memory is injected once (not re-pushed every matching turn). Reset
   * only with the session; the agent still has the memory in-context after.
   */
  surfacedMemories: Set<string>;
  /**
   * What `buildOptions` just handed the runtime — every system-prompt section,
   * MCP server and skill — waiting to be stamped onto the NEXT init row, then
   * cleared. One-shot because the Claude runtime can emit `system/init` more
   * than once per subprocess, and 50KB of prompt repeated on each would bloat
   * the transcript with copies of something that was only sent once.
   */
  pendingSentContext?: SentContext;
  /**
   * This chat's runtime timeline — which actor was in which state, for how long
   * (see metrics-activity.ts). Fed from the same neutral events the transcript
   * is, and a no-op when no MetricsService is wired, so nothing here has to be
   * conditional on telemetry being on.
   */
  activity: ActivityTracker;
}

/** Count one use of something in the usage ledger, against the session it was bound for. */
export type RecordUse = (row: {
  category: MetricEvent["category"];
  identifier: string;
  detail?: string;
}) => void;
