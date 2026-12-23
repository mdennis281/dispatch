/**
 * WebSocket wire protocol. Everything the client receives is a WsServerEvent;
 * everything the client sends is a WsClientAction. Both are discriminated on
 * `type` and tagged with `chatId` where a chat is involved. Zod schemas double
 * as the inbound validator at the WS boundary.
 */
import * as z from "zod";
import {
  ChatStatusSchema,
  AgentActivitySchema,
  EffortSchema,
  HarnessKindSchema,
  ImageRefSchema,
  PermissionDecisionSchema,
  SendModeSchema,
} from "./common.js";
import { SchedulerEventSchema } from "./scheduler.js";
import {
  ChatSchema,
  ProjectSchema,
  RunnerInstanceSchema,
  PRInfoSchema,
  PrRecordSchema,
  WorkflowRunSchema,
  WorktreeInfoSchema,
  TerminalInfoSchema,
  ProjectMemorySchema,
} from "./domain.js";
import {
  ChatMessageSchema,
  PermissionRequestSchema,
  AttentionItemSchema,
  MessagePartSchema,
} from "./messages.js";
import { AttentionFilterSchema } from "./notify.js";
import { ArtifactSummarySchema } from "./artifacts.js";
import { ProjectConfigSchema, ProjectConfigErrorSchema, BROWSER_MCP_SERVERS } from "./project-config.js";
import { UsageSnapshotSchema } from "./usage.js";
import { WorkflowExemptionSchema } from "./workflow.js";
import { TerminalBackendInfoSchema, TerminalPortForwardSchema } from "./terminal-backend.js";

/* =============================================================== server → client */

/** Initial handshake after WS connect. */
export const HelloEventSchema = z.object({
  type: z.literal("hello"),
  serverTime: z.number().int(),
  /**
   * The build stamp of the payload answering this socket, when it has one (a
   * release install; a source checkout has no manifest and sends nothing).
   *
   * This is what turns the nastiest failure in the whole protocol into a
   * sentence. The service worker caches hashed assets aggressively and a
   * long-lived installed window can sit on a bundle for days, so a tab can be
   * talking to a server it wasn't built against. When that happens the schemas
   * disagree, frames fail validation, and the client drops them — silently, with
   * the status dot still green and the UI simply frozen. Comparing this against
   * the client's own `__BUILD_VERSION__` lets that be reported as "this tab is
   * stale, reload" instead of being invisible.
   */
  version: z.string().optional(),
});

/**
 * Answer to a client `ping`, echoing its nonce.
 *
 * The transport-level ping the server already sends (see routes/ws.ts) cannot do
 * this job: the browser WebSocket API exposes no ping/pong event to JavaScript
 * at all, so a client has no way to observe one. Without an APPLICATION-level
 * round trip there is no way to distinguish an idle socket from a dead one — and
 * a socket reaped by a proxy or an OS suspend keeps `readyState === OPEN`, so the
 * client sits on a green dot forever waiting for a `close` that never comes.
 */
export const PongEventSchema = z.object({
  type: z.literal("pong"),
  nonce: z.string(),
});

/** A newly-appended transcript row for a chat. */
export const ChatMessageEventSchema = z.object({
  type: z.literal("chat-message"),
  chatId: z.string(),
  message: ChatMessageSchema,
});

/** Token-level streaming delta for an in-flight assistant/thinking message. */
export const MessageChunkEventSchema = z.object({
  type: z.literal("message-chunk"),
  chatId: z.string(),
  messageId: z.string(),
  delta: z.string(),
  channel: z.enum(["text", "thinking"]),
});

/** Live status + derived activity for a chat (drives the "working…" header). */
export const ChatStatusEventSchema = z.object({
  type: z.literal("chat-status"),
  chatId: z.string(),
  status: ChatStatusSchema,
  activity: AgentActivitySchema.optional(),
  /**
   * Steering/queued messages submitted while the turn is running that the agent
   * hasn't consumed yet. Drives the composer's "N queued" chip off server truth,
   * so it clears the instant the message is injected — not only at turn end.
   */
  queued: z.number().int().nonnegative().optional(),
  /**
   * Sends DELIBERATELY withheld by a `sendMode: "queue"` (or the fresh-turn half
   * of an `"interrupt"`), waiting for this turn to settle. Separate from
   * `queued` above because the two say opposite things about where the message
   * is: `queued` has already been handed to the agent's input and may be read at
   * any moment, where these have not been handed over at all and cannot be seen
   * until the next turn starts.
   */
  pending: z.number().int().nonnegative().optional(),
  /**
   * A `watch_pr` on this chat has run to a terminal state (the PR merged/closed)
   * and hasn't been superseded by a new user message. Lets the sidebar render a
   * settled chat's dot green ("PR done") instead of the neutral idle gray — it
   * only reads as green once `status` is also back to `idle` (no active agent).
   */
  prSettled: z.boolean().optional(),
});

/**
 * The main loop's context-window occupancy moved — sent mid-turn, not just on
 * the turn's `result` row. The composer meter used to read only that row, so it
 * sat blank through a long turn whenever the transcript window had trimmed the
 * previous turn's result away.
 */
export const ChatContextEventSchema = z.object({
  type: z.literal("chat-context"),
  chatId: z.string(),
  contextTokens: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().positive().optional(),
});

/**
 * This chat's live guard exemptions changed — one was granted, used up, or
 * revoked. Always the FULL list, never a delta: the client renders a persistent
 * chip off it, and a chip that drifts from what the server is actually enforcing
 * is worse than no chip. Empty array = back to fully guarded.
 */
export const ChatExemptionsEventSchema = z.object({
  type: z.literal("chat-exemptions"),
  chatId: z.string(),
  exemptions: z.array(WorkflowExemptionSchema),
});

/**
 * Which of the bundled browser servers have a browser the human could watch in
 * this chat — the live-preview presence hint for the chat header. Always the
 * FULL list; empty means none. Raised when a session's tool call on one of
 * them comes back and its shim has a preview descriptor, cleared when the
 * session ends or the chat is deleted. A hint, not proof: confirm with
 * `GET /api/chats/:id/browser` before opening a viewer. See
 * `browser-preview.ts` for the whole protocol.
 */
export const ChatBrowserEventSchema = z.object({
  type: z.literal("chat-browser"),
  chatId: z.string(),
  servers: z.array(z.enum(BROWSER_MCP_SERVERS)),
});

/** A permission decision is required (from canUseTool). */
export const PermissionRequestEventSchema = z.object({
  type: z.literal("permission-request"),
  chatId: z.string(),
  request: PermissionRequestSchema,
});

/** A previously-open permission request was resolved. */
export const PermissionResolvedEventSchema = z.object({
  type: z.literal("permission-resolved"),
  chatId: z.string(),
  requestId: z.string(),
  decision: PermissionDecisionSchema,
});

/** Add an item to the global Attention Queue. */
export const AttentionAddEventSchema = z.object({
  type: z.literal("attention-add"),
  item: AttentionItemSchema,
});

/** Remove/resolve an Attention Queue item. */
export const AttentionResolveEventSchema = z.object({
  type: z.literal("attention-resolve"),
  id: z.string(),
  chatId: z.string().optional(),
});

/**
 * The app-wide Attention Queue filter changed (`PUT /api/settings`).
 *
 * It is broadcast rather than left for each client to notice on its next
 * startup fetch because the filter is app-wide BY DESIGN — the whole argument
 * for storing it server-side is that two open windows must not disagree about
 * how many chats are waiting, which a reload-to-find-out would reintroduce.
 */
export const AttentionFilterEventSchema = z.object({
  type: z.literal("attention-filter"),
  filter: AttentionFilterSchema,
});

/** A line of subApp runner output. */
export const RunnerLogEventSchema = z.object({
  type: z.literal("runner-log"),
  runnerId: z.string(),
  stream: z.enum(["stdout", "stderr"]),
  line: z.string(),
  ts: z.number().int(),
});

/** A runner instance's state changed. */
export const RunnerUpdateEventSchema = z.object({
  type: z.literal("runner-update"),
  runner: RunnerInstanceSchema,
});

/** A PR's rich status changed. */
export const PrUpdateEventSchema = z.object({
  type: z.literal("pr-update"),
  chatId: z.string().optional(),
  pr: PRInfoSchema,
});

/**
 * A tracked PR's registry row changed — the PR catalog's live feed.
 *
 * Separate from `pr-update` rather than replacing it, because they answer
 * different questions. `pr-update` is a one-shot "here is a PR I just acted on",
 * scoped to a chat and keyed by NUMBER, which is why the project roster could
 * never safely fold it in (numbers collide across repos). This carries the whole
 * registry row under its `repo#number` key, so a client can render the catalog
 * from the event stream alone — which is what removes the fetch-on-open the old
 * overlay structurally required.
 */
export const PrRecordUpdateEventSchema = z.object({
  type: z.literal("pr-record-update"),
  record: PrRecordSchema,
});

/** A GitHub Actions run's state changed. */
export const WorkflowUpdateEventSchema = z.object({
  type: z.literal("workflow-update"),
  chatId: z.string().optional(),
  run: WorkflowRunSchema,
});

/** A worktree was created / its diff-vs-base stats changed. */
export const WorktreeUpdateEventSchema = z.object({
  type: z.literal("worktree-update"),
  chatId: z.string().optional(),
  worktree: WorktreeInfoSchema,
});

/** A persistent terminal was created / changed state (cwd/status/busy). */
export const TerminalUpdateEventSchema = z.object({
  type: z.literal("terminal-update"),
  terminal: TerminalInfoSchema,
});

/** A line (or chunk) of terminal I/O for the live read-only view. `command` is
 *  the agent-issued command line echoed by the manager (shells run with stdin
 *  piped and no prompt echo); stdout/stderr are the shell's real streams. */
export const TerminalOutputEventSchema = z.object({
  type: z.literal("terminal-output"),
  terminalId: z.string(),
  chatId: z.string(),
  stream: z.enum(["command", "stdout", "stderr"]),
  chunk: z.string(),
  ts: z.number().int(),
});

/** A terminal was torn down (chat deleted / cap teardown / shell exit). */
export const TerminalClosedEventSchema = z.object({
  type: z.literal("terminal-closed"),
  terminalId: z.string(),
  chatId: z.string(),
});

/**
 * The terminal backends registered by plugins, and the remote ports they
 * forward, changed. A full snapshot — both lists are tiny, and a snapshot
 * cannot drift the way a stream of deltas can across a reconnect. Never sent
 * on an install with no backend plugin.
 */
export const TerminalBackendsEventSchema = z.object({
  type: z.literal("terminal-backends"),
  backends: z.array(TerminalBackendInfoSchema),
  ports: z.array(TerminalPortForwardSchema),
});

/** A per-turn rollback checkpoint was written. */
export const CheckpointEventSchema = z.object({
  type: z.literal("checkpoint"),
  chatId: z.string(),
  messageId: z.string(),
  ref: z.string(),
});

/** Chat metadata changed (title/mode/effort/sessionId/worktrees/prs). */
export const ChatUpdateEventSchema = z.object({
  type: z.literal("chat-update"),
  chat: ChatSchema,
});

/** A chat was deleted (its record + live session are gone). Every client drops
 *  it from the sidebar + Attention Queue; deletion is thus authoritative over the
 *  bus, not just a REST side effect on the initiating tab. */
export const ChatDeletedEventSchema = z.object({
  type: z.literal("chat-deleted"),
  chatId: z.string(),
  projectId: z.string().optional(),
});

/** Project config changed. */
export const ProjectUpdateEventSchema = z.object({
  type: z.literal("project-update"),
  project: ProjectSchema,
});

/**
 * A project's authored `.dispatch/` config was (re)loaded — on discovery,
 * a watcher-triggered reload, or an explicit reload request. Carries the source
 * dir (null when the project has no `.dispatch/`), the normalized config
 * (null on none / an unparseable manifest), and any structured load errors.
 */
export const ProjectConfigUpdateEventSchema = z.object({
  type: z.literal("project-config-update"),
  projectId: z.string(),
  sourceDir: z.string().nullable(),
  config: ProjectConfigSchema.nullable(),
  errors: z.array(ProjectConfigErrorSchema).default([]),
});

/** A project memory was created or updated (agent `remember` or panel edit). */
export const MemoryUpdateEventSchema = z.object({
  type: z.literal("memory-update"),
  projectId: z.string(),
  memory: ProjectMemorySchema,
});

/** A project memory was deleted (agent `forget` or panel delete). */
export const MemoryDeletedEventSchema = z.object({
  type: z.literal("memory-deleted"),
  projectId: z.string(),
  name: z.string(),
});

/**
 * An artifact got a new version — `artifact_create` or `artifact_update`.
 *
 * Broadcast to every socket (like `memory-update`) rather than only to the
 * chat's subscribers, because the browser cache PRELOADS: an agent editing a
 * page in a chat you are not looking at should have that version on the
 * device by the time you open it. It also moves a pane that follows "latest"
 * without the transcript card having rendered — the card was the only signal
 * before this, so a pane open over a scrolled-away or collapsed transcript sat
 * on a stale version.
 *
 * Keep the shape stable: the popout window consumes it too.
 */
export const ArtifactUpdatedEventSchema = z.object({
  type: z.literal("artifact-updated"),
  chatId: z.string(),
  projectId: z.string(),
  artifactId: z.string(),
  /** The version this write produced — always the newest. */
  version: z.number().int().positive(),
  /**
   * The artifact's meta WITHOUT asset manifests (see `ArtifactSummarySchema`
   * for why) — title, type and the version list. The full meta is one `/head`
   * away; this version's manifest comes with its content.
   */
  meta: ArtifactSummarySchema,
  /** See `ArtifactHead.expiresAt`. */
  expiresAt: z.number(),
});

/** Account usage (5h + weekly) refreshed — drives the header usage meter. Global
 *  (no chatId): the server polls once and fans the snapshot out to every client. */
export const UsageUpdateEventSchema = z.object({
  type: z.literal("usage-update"),
  usage: UsageSnapshotSchema,
});

/** The release this payload was built as, read from `app/release-manifest.json`. */
export const InstalledReleaseSchema = z.object({
  version: z.string(),
  tag: z.string(),
  sha: z.string().optional(),
  builtAt: z.string().optional(),
  /** When the installer put it here, from `current.json`. Absent on a hand-built payload. */
  installedAt: z.string().optional(),
});
export type InstalledRelease = z.infer<typeof InstalledReleaseSchema>;

/**
 * Which stream of builds this install follows.
 *
 * A channel is the GitHub `prerelease` flag, not a separate tag namespace: every
 * merge to `main` publishes a prerelease, and the promote workflow re-runs the
 * full gate against that exact sha and then flips the SAME release to
 * `prerelease: false`. So a stable build is bit-identical to the unstable build
 * it was promoted from, and `releases/latest` — which GitHub filters prereleases
 * out of server-side — is the stable head with no client-side rule to get wrong.
 */
export const UpdateChannelSchema = z.enum(["stable", "unstable"]);
export type UpdateChannel = z.infer<typeof UpdateChannelSchema>;

/** The newest published release, as GitHub reports it. */
export const LatestReleaseSchema = z.object({
  version: z.string(),
  tag: z.string(),
  url: z.string(),
  name: z.string().optional(),
  publishedAt: z.string().optional(),
});
export type LatestRelease = z.infer<typeof LatestReleaseSchema>;

/**
 * Everything the update surfaces need in one object.
 *
 * `supported: false` is the honest answer for a dev checkout run from source:
 * there is no `release-manifest.json`, so there is no installed release to
 * compare against and no installer that would know what to replace. Clients hide
 * every update affordance on it rather than showing a broken one.
 *
 * `available` is deliberately its own field rather than something the client
 * derives: an unorderable tag pair (a semver release) must read as "no update",
 * and duplicating that rule in the client is how the two drift apart.
 */
export const UpdateStatusSchema = z.object({
  supported: z.boolean(),
  installed: InstalledReleaseSchema.nullable(),
  latest: LatestReleaseSchema.nullable(),
  available: z.boolean(),
  /** Ms epoch of the last completed check, or null if none has finished. */
  checkedAt: z.number().int().nullable(),
  /** Why the last check did not produce a result. The previous result is kept. */
  error: z.string().optional(),
  /** An install was launched from this server and it is on its way down. */
  installing: z.boolean().optional(),
  /** Which channel `latest` is the head of, and what this install follows. */
  channel: UpdateChannelSchema,
  /**
   * The installed build is NEWER than the channel head — you switched unstable →
   * stable while running a build stable has not been promoted to yet.
   *
   * Its own field rather than something the client derives, for the same reason
   * `available` is: it is the one case where "no update" and "nothing to do" are
   * different answers, and the client has to offer an explicit step-back instead
   * of silently looking like the channel switch did nothing.
   */
  ahead: z.boolean().optional(),
});
export type UpdateStatus = z.infer<typeof UpdateStatusSchema>;

/**
 * How far a running install has got.
 *
 * These are derived from the installer's PROSE on stdout, not from anything it
 * declares: `tools/install.mjs` writes no progress file and never advances the
 * `phase` in `update.json` (that field is a constant `"launched"`, written by
 * the server before the spawn). Matching on its output is therefore the only
 * signal that exists — see `services/update-progress.ts` for the markers, and
 * keep them in step with the installer if its wording changes. A phase that
 * stops being recognised degrades to "stuck on the previous one", never to a
 * wrong claim of success.
 *
 * The order here is the order they happen in, and clients rely on that: the
 * index is what drives a monotonic progress bar, so a phase must never be
 * re-ordered or removed without moving the client's ratchet with it.
 */
export const UpdatePhaseSchema = z.enum([
  /** No install has ever been launched from this root. */
  "idle",
  /** `update.json` exists but the installer has not printed anything yet. */
  "launching",
  "resolving",
  "downloading",
  "verifying",
  "extracting",
  "dependencies",
  "stopping",
  /**
   * The swap itself. Never reported BY the server — the rename happens while
   * nothing is listening, so this is the client's name for "the installer said
   * it was stopping and then the socket died", which is the expected path.
   */
  "swapping",
  "relinking",
  "starting",
  "done",
  "failed",
]);
export type UpdatePhase = z.infer<typeof UpdatePhaseSchema>;

/**
 * A read of `update.json` + `update.log`, which is all the state an in-flight
 * install has. Deliberately derived from disk on every request rather than held
 * in memory: the process that answers this is usually NOT the process that
 * started the install, and the interesting reads happen either side of a
 * restart that wipes anything in-process.
 */
export const UpdateProgressSchema = z.object({
  /** An install was launched and the log has not reached a terminal phase. */
  inFlight: z.boolean(),
  phase: UpdatePhaseSchema,
  /** Release being installed, from `update.json`. */
  tag: z.string().nullable(),
  /** ISO timestamp the installer was spawned at. */
  startedAt: z.string().nullable(),
  /** The installer's own error line, when `phase` is `"failed"`. */
  failure: z.string().nullable(),
  /**
   * Tail of the installer's output for THIS install. Omitted entirely for an
   * unauthenticated caller — the phase alone is enough to drive the screen, and
   * the log carries filesystem paths.
   */
  log: z.array(z.string()).optional(),
});
export type UpdateProgress = z.infer<typeof UpdateProgressSchema>;

/**
 * A newer release appeared. Global (no chatId), pushed the moment the poller
 * first sees it so the nudge shows up without waiting for a reload — the check
 * runs on an hours-long interval, and a tab left open would otherwise never
 * learn about the release it is being asked to install.
 */
export const UpdateAvailableEventSchema = z.object({
  type: z.literal("update-available"),
  status: UpdateStatusSchema,
});

/** One chat the boot pass acted on, as the banner lists it. */
export const RestartResumeEntrySchema = z.object({
  chatId: z.string(),
  title: z.string(),
  projectId: z.string(),
  /** What it was doing when the server stopped. */
  was: z.enum(["running", "waiting", "awaiting-input", "queued"]),
});
export type RestartResumeEntry = z.infer<typeof RestartResumeEntrySchema>;

/**
 * What this boot did about chats a deliberate restart cut short.
 *
 * Reports THIS process's startup, so it is deliberately not durable — a banner
 * that outlived the boot it describes would be claiming something happened just
 * now that happened two restarts ago. Null once dismissed or once there was
 * nothing to say.
 */
export const RestartResumeStatusSchema = z.object({
  /** When the boot pass ran, epoch ms. */
  at: z.number().int(),
  /**
   * Whether the build changed across the restart. Derived by comparing the sha
   * recorded at shutdown against the running payload's, so it is right for
   * `pnpm app:upgrade` and the in-app installer alike, and honestly says
   * `restart` on a source checkout that has no sha either side.
   */
  cause: z.enum(["update", "restart"]),
  /** Chats continued automatically — what the undo button takes back. */
  resumed: z.array(RestartResumeEntrySchema),
  /** Chats left alone because they were blocked on a human. */
  needsInput: z.array(RestartResumeEntrySchema),
});
export type RestartResumeStatus = z.infer<typeof RestartResumeStatusSchema>;

/**
 * The boot pass finished, or its banner was dismissed/undone. Global (no
 * chatId): it is a statement about the restart, not about one chat.
 */
export const RestartResumeEventSchema = z.object({
  type: z.literal("restart-resume"),
  status: RestartResumeStatusSchema.nullable(),
});

/** A transient toast/notice. */
export const NoticeEventSchema = z.object({
  type: z.literal("notice"),
  chatId: z.string().optional(),
  level: z.enum(["info", "warn", "error"]),
  text: z.string(),
});

/**
 * A plugin's own event, published by `ctx.emit` on the server and consumed by
 * that plugin's client half (`host.events.onPlugin`, workstream E).
 *
 * ONE generic member instead of a schema per plugin keeps the wire closed and
 * typed — every frame still parses against `WsServerEventSchema` — while
 * leaving `payload` as the plugin's own contract with itself. `plugin` is the
 * discriminator a client host routes on; `chatId` lets the usual per-chat
 * tagging apply when the event is about one chat.
 */
export const PluginEventSchema = z.object({
  type: z.literal("plugin-event"),
  plugin: z.string(),
  chatId: z.string().optional(),
  payload: z.unknown(),
});

/**
 * A plugin's stored settings changed — saved from the Settings pane, written
 * by the plugin itself (`ctx.settings.set` / `host.settings.set`), or noticed
 * on disk after the OTHER instance wrote them (both share config/). Carries
 * the whole blob, which every signed-in client can already read from
 * `GET /api/plugins`; it is how `host.settings.get()` stays current without a
 * poll, and how an open Settings pane sees a key the plugin just wrote.
 */
export const PluginSettingsEventSchema = z.object({
  type: z.literal("plugin-settings"),
  plugin: z.string(),
  settings: z.record(z.string(), z.unknown()),
});

/**
 * The server finished handling a `send-message` that carried a `clientId`.
 *
 * Needed beside the user row's own echo because not every accepted send writes
 * a row right away: a mid-turn `queue`/`interrupt` send is parked in the
 * broker with no row until the turn settles, and without this its pending
 * ghost would sit in the transcript until then. `error` set means the send was
 * refused and the text exists nowhere but the client's ghost.
 */
export const SendAckEventSchema = z.object({
  type: z.literal("send-ack"),
  chatId: z.string(),
  clientId: z.string(),
  /** Why the send failed; absent means the server accepted it. */
  error: z.string().optional(),
});

/** An error surfaced to the client. */
export const ErrorEventSchema = z.object({
  type: z.literal("error"),
  chatId: z.string().optional(),
  message: z.string(),
  detail: z.string().optional(),
  /**
   * A machine-readable kind, when the error has one a client acts on rather
   * than just shows. `"provider-unavailable"` (`PROVIDER_UNAVAILABLE`) is a
   * send refused because the chat's provider cannot run it — the composer
   * keeps the draft and points at the provider switch instead of a toast.
   */
  code: z.string().optional(),
});

/**
 * The set of registered providers changed — a provider plugin was enabled or
 * disabled. A bare signal: the client re-reads `/api/harnesses`, whose answer
 * carries capabilities and descriptors this event would otherwise have to
 * duplicate a schema for.
 *
 * This is what makes a chat on a disabled provider recover BY ITSELF when the
 * plugin comes back (#426). Its unavailable state is derived from that list,
 * so without the nudge an open tab kept showing "provider unavailable" until
 * the next reconnect.
 */
export const ProvidersChangedEventSchema = z.object({
  type: z.literal("providers-changed"),
});

/**
 * The SSH key store changed — a key added, renamed or deleted, or a grant made
 * or revoked (by an approval card, Settings, or the other instance). A bare
 * signal: Settings → SSH keys re-reads `/api/ssh-keys`, so the grant an agent
 * just got approved shows up without a reload. Never carries key material.
 */
export const SshKeysChangedEventSchema = z.object({
  type: z.literal("ssh-keys-changed"),
});

/**
 * The server is going away ON PURPOSE — someone hit Stop, or a signal arrived.
 *
 * Without this a deliberate shutdown is indistinguishable from a crashed server
 * or a dropped wifi link: every open tab just watches its socket die and starts
 * reconnecting forever. That's wrong in one window and much worse in host mode,
 * where the tabs that need telling are on someone else's phone. Sent to every
 * socket immediately before teardown starts, so clients can stop retrying and
 * say what actually happened.
 */
export const ServerShutdownEventSchema = z.object({
  type: z.literal("server-shutdown"),
  /** Where the stop came from — "api request", "SIGINT", "desktop request". */
  reason: z.string().optional(),
  /**
   * The launcher will start the server again: this is a restart, not a stop.
   * Clients wait for the new process and reload instead of offering a
   * Reconnect that would find nothing there yet.
   */
  restarting: z.boolean().optional(),
});

export const WsServerEventSchema = z.discriminatedUnion("type", [
  HelloEventSchema,
  PongEventSchema,
  ChatMessageEventSchema,
  MessageChunkEventSchema,
  ChatStatusEventSchema,
  ChatContextEventSchema,
  ChatExemptionsEventSchema,
  ChatBrowserEventSchema,
  PermissionRequestEventSchema,
  PermissionResolvedEventSchema,
  AttentionAddEventSchema,
  AttentionResolveEventSchema,
  AttentionFilterEventSchema,
  RunnerLogEventSchema,
  RunnerUpdateEventSchema,
  PrUpdateEventSchema,
  PrRecordUpdateEventSchema,
  WorkflowUpdateEventSchema,
  WorktreeUpdateEventSchema,
  TerminalUpdateEventSchema,
  TerminalOutputEventSchema,
  TerminalClosedEventSchema,
  TerminalBackendsEventSchema,
  CheckpointEventSchema,
  ChatUpdateEventSchema,
  ChatDeletedEventSchema,
  ProjectUpdateEventSchema,
  ProjectConfigUpdateEventSchema,
  MemoryUpdateEventSchema,
  MemoryDeletedEventSchema,
  ArtifactUpdatedEventSchema,
  UsageUpdateEventSchema,
  UpdateAvailableEventSchema,
  RestartResumeEventSchema,
  NoticeEventSchema,
  SendAckEventSchema,
  ErrorEventSchema,
  ServerShutdownEventSchema,
  SchedulerEventSchema,
  PluginEventSchema,
  PluginSettingsEventSchema,
  ProvidersChangedEventSchema,
  SshKeysChangedEventSchema,
]);
export type WsServerEvent = z.infer<typeof WsServerEventSchema>;
export type WsServerEventType = WsServerEvent["type"];

/* =============================================================== client → server */

/** Start a new chat under a project. */
export const CreateChatActionSchema = z.object({
  type: z.literal("create-chat"),
  projectId: z.string(),
  title: z.string().optional(),
  modeId: z.string().optional(),
  agentId: z.string().optional(),
  personaId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  effort: EffortSchema.optional(),
  harness: HarnessKindSchema.optional(),
  model: z.string().optional(),
  /** Login account; otherwise the chosen provider's default subscription. */
  subscriptionId: z.string().optional(),
});

/** Subscribe / unsubscribe a socket to a chat's fine-grained stream. */
export const SubscribeActionSchema = z.object({
  type: z.literal("subscribe"),
  chatId: z.string(),
});
export const UnsubscribeActionSchema = z.object({
  type: z.literal("unsubscribe"),
  chatId: z.string(),
});

/** Send a user message (starts/continues a turn). */
export const SendMessageActionSchema = z.object({
  type: z.literal("send-message"),
  chatId: z.string(),
  text: z.string().optional(),
  images: z.array(ImageRefSchema).optional(),
  /** Authorship breakdown for a composed message, such as a quick-action instruction. */
  parts: z.array(MessagePartSchema).optional(),
  effort: EffortSchema.optional(),
  priority: z.enum(["now", "next", "later"]).optional(),
  /**
   * What this send does to a turn already in flight. Absent = `steer`, which is
   * what every client did before the field existed. Ignored when nothing is
   * running: there is no turn to hold behind or cut off.
   */
  sendMode: SendModeSchema.optional(),
  /**
   * The composer's own id for this send, echoed back on the user row it
   * produces and on the `send-ack` that settles it. It is what lets the client
   * draw the message the instant Send is pressed and swap it for the real row
   * in place — matching on text instead would merge two identical "yes"es sent
   * back to back, or leave a ghost behind when the server rewrote the text.
   */
  clientId: z.string().max(64).optional(),
});

/** Queue a steering message while a turn is running. */
export const SteerActionSchema = z.object({
  type: z.literal("steer"),
  chatId: z.string(),
  text: z.string(),
  priority: z.enum(["now", "next", "later"]).optional(),
});

/** Answer a permission card. */
export const AnswerPermissionActionSchema = z.object({
  type: z.literal("answer-permission"),
  chatId: z.string(),
  requestId: z.string(),
  decision: PermissionDecisionSchema,
  updatedInput: z.record(z.string(), z.unknown()).optional(),
  /** Deny reason. */
  message: z.string().optional(),
  /** Persist an "always allow" rule. */
  remember: z.boolean().optional(),
});

/** One question's answer within a multi-question AskUserQuestion. */
export const QuestionAnswerSchema = z.object({
  /** Index into the tool input's `questions[]`. */
  questionIndex: z.number().int(),
  optionId: z.string().optional(),
  answer: z.string().optional(),
  /**
   * Extra instructions typed alongside the chosen option. Unlike `answer` (which
   * REPLACES the selection when the user types a custom answer), notes travel
   * WITH the choice — "this option, but also…". Folded into the answer string
   * server-side; see buildQuestionAnswer for why it can't ride its own field.
   */
  notes: z.string().optional(),
  /** Images pasted into the notes — already uploaded to the chat's assets. */
  images: z.array(ImageRefSchema).optional(),
});
export type QuestionAnswer = z.infer<typeof QuestionAnswerSchema>;

/** Answer an AskUserQuestion prompt. */
export const AnswerQuestionActionSchema = z.object({
  type: z.literal("answer-question"),
  chatId: z.string(),
  requestId: z.string(),
  /** Single-question shape (kept for the common case). */
  optionId: z.string().optional(),
  answer: z.string().optional(),
  /** Extra instructions accompanying the single-question choice. */
  notes: z.string().optional(),
  /** Images attached to those notes (uploaded chat assets). */
  images: z.array(ImageRefSchema).optional(),
  /** Multi-question shape — one entry per question; supersedes optionId/answer. */
  answers: z.array(QuestionAnswerSchema).optional(),
});

/** Refresh an agent-configured question timeout while the human is interacting. */
export const QuestionActivityActionSchema = z.object({
  type: z.literal("question-activity"),
  chatId: z.string(),
  requestId: z.string(),
});

/** Decline an AskUserQuestion prompt without answering it. */
export const DeclineQuestionActionSchema = z.object({
  type: z.literal("decline-question"),
  chatId: z.string(),
  requestId: z.string(),
});

/** Switch the chat's mode mid-run. `null` clears the chat's pin (inherit). */
export const SetModeActionSchema = z.object({
  type: z.literal("set-mode"),
  chatId: z.string(),
  modeId: z.string().nullable(),
});

/** Switch the chat's agent. */
export const SetAgentActionSchema = z.object({
  type: z.literal("set-agent"),
  chatId: z.string(),
  agentId: z.string().nullable(),
});

/** Set the chat's reasoning effort. `null` clears the chat's pin (inherit). */
export const SetEffortActionSchema = z.object({
  type: z.literal("set-effort"),
  chatId: z.string(),
  effort: EffortSchema.nullable(),
});

/** Switch the model backing the chat's session (applies live + persists). */
export const SetModelActionSchema = z.object({
  type: z.literal("set-model"),
  chatId: z.string(),
  /**
   * SDK model id, e.g. "claude-opus-4-8" / "claude-sonnet-4-6" / "claude-haiku-4-5".
   * `null` (or an empty string, the older spelling) clears the pin.
   */
  model: z.string().nullable(),
});

/** Move an existing transcript to another runtime through a neutral handoff. */
export const SetHarnessActionSchema = z.object({
  type: z.literal("set-harness"),
  chatId: z.string(),
  harness: HarnessKindSchema,
});

/**
 * Move a chat to another login account. Same provider: the native session is
 * carried across when it can be, else a transcript handoff. Another provider:
 * exactly `set-harness`, landing on the named account.
 */
export const SetSubscriptionActionSchema = z.object({
  type: z.literal("set-subscription"),
  chatId: z.string(),
  subscriptionId: z.string(),
});

/** (Re)generate the chat's AI title from its recent messages. */
export const RegenerateTitleActionSchema = z.object({
  type: z.literal("regenerate-title"),
  chatId: z.string(),
});

/** Set an explicit chat title (rename); persists + emits `chat-update`. */
export const SetTitleActionSchema = z.object({
  type: z.literal("set-title"),
  chatId: z.string(),
  title: z.string(),
});

/** Interrupt the running turn. */
export const InterruptActionSchema = z.object({
  type: z.literal("interrupt"),
  chatId: z.string(),
});

/** Longest compaction focus the meter or an agent may hand over. */
export const COMPACT_FOCUS_MAX = 2000;

/**
 * Compact the model's context in place (native SDK `/compact`). `focus` is
 * what the summary must keep — `/compact <focus>` on Claude, an injected
 * note on Codex. Absent, the app-wide default focus (if any) applies.
 */
export const CompactContextActionSchema = z.object({
  type: z.literal("compact-context"),
  chatId: z.string(),
  focus: z.string().trim().max(COMPACT_FOCUS_MAX).optional(),
});

/** Clear the model's context (native SDK `/clear`); the transcript is kept. */
export const ClearContextActionSchema = z.object({
  type: z.literal("clear-context"),
  chatId: z.string(),
});

/**
 * Settle a chat stuck on `failed`/`error` back to `idle` without sending a
 * message. Those two statuses only ever cleared on the NEXT turn, so a chat
 * whose last turn died sat in the sidebar's "needs input" queue until you
 * either talked to it or deleted it. A no-op on any other status.
 */
export const ClearErrorActionSchema = z.object({
  type: z.literal("clear-error"),
  chatId: z.string(),
});

/** Roll back the chat (code + conversation) to a given message. */
export const RollbackActionSchema = z.object({
  type: z.literal("rollback"),
  chatId: z.string(),
  messageId: z.string(),
});

/** Start a subApp runner in a worktree. */
export const StartRunnerActionSchema = z.object({
  type: z.literal("start-runner"),
  projectId: z.string().optional(),
  chatId: z.string().optional(),
  /** Explicit worktree/dir to run in. Omit to resolve one from `branch`. */
  worktreePath: z.string().optional(),
  /** Branch to run on — resolves to (or creates) a worktree when no path given. */
  branch: z.string().optional(),
  subAppId: z.string(),
});

/** Stop a subApp runner (tree-kill). */
export const StopRunnerActionSchema = z.object({
  type: z.literal("stop-runner"),
  runnerId: z.string(),
});

/** Create a git worktree for a chat/branch. */
export const CreateWorktreeActionSchema = z.object({
  type: z.literal("create-worktree"),
  chatId: z.string(),
  projectId: z.string(),
  branch: z.string(),
});

/** Remove a git worktree. */
export const RemoveWorktreeActionSchema = z.object({
  type: z.literal("remove-worktree"),
  chatId: z.string().optional(),
  worktreePath: z.string(),
});

/** Detach a worktree from a chat's ATTRIBUTION only — unlink the record without
 *  deleting the worktree on disk. Lets the user fix a mis-attributed worktree row
 *  (a sibling task's worktree wrongly shown under this chat). */
export const DetachWorktreeActionSchema = z.object({
  type: z.literal("detach-worktree"),
  chatId: z.string(),
  worktreePath: z.string(),
});

/** A GitHub control-plane operation (PRs + Actions). */
export const GhActionSchema = z.object({
  type: z.literal("gh-action"),
  chatId: z.string().optional(),
  projectId: z.string().optional(),
  op: z.enum([
    "ship",
    "refresh",
    "merge",
    "hold",
    "unhold",
    "label",
    "unlabel",
    "rerun",
    "resolve-thread",
    "review",
    "dispatch",
  ]),
  prNumber: z.number().int().optional(),
  /** For label/unlabel. */
  label: z.string().optional(),
  /** For resolve-thread. */
  threadId: z.string().optional(),
  /** For dispatch: workflow file/name + ref + inputs. */
  workflow: z.string().optional(),
  ref: z.string().optional(),
  inputs: z.record(z.string(), z.string()).optional(),
});

/** Liveness probe. The server answers with `pong` carrying the same nonce. */
export const PingActionSchema = z.object({
  type: z.literal("ping"),
  nonce: z.string(),
});

export const WsClientActionSchema = z.discriminatedUnion("type", [
  PingActionSchema,
  CreateChatActionSchema,
  SubscribeActionSchema,
  UnsubscribeActionSchema,
  SendMessageActionSchema,
  SteerActionSchema,
  AnswerPermissionActionSchema,
  AnswerQuestionActionSchema,
  QuestionActivityActionSchema,
  DeclineQuestionActionSchema,
  SetModeActionSchema,
  SetAgentActionSchema,
  SetEffortActionSchema,
  SetModelActionSchema,
  SetHarnessActionSchema,
  SetSubscriptionActionSchema,
  RegenerateTitleActionSchema,
  SetTitleActionSchema,
  InterruptActionSchema,
  CompactContextActionSchema,
  ClearContextActionSchema,
  ClearErrorActionSchema,
  RollbackActionSchema,
  StartRunnerActionSchema,
  StopRunnerActionSchema,
  CreateWorktreeActionSchema,
  RemoveWorktreeActionSchema,
  DetachWorktreeActionSchema,
  GhActionSchema,
]);
export type WsClientAction = z.infer<typeof WsClientActionSchema>;
export type WsClientActionType = WsClientAction["type"];
