/**
 * The integration chat stream's engine — everything about
 * `GET /api/integration/chats/:id/stream` that is not HTTP. The route
 * (`routes/integration-stream.ts`) owns the socket; this owns what goes down it.
 *
 * ONE bus subscription for every stream, not one per connection, because the
 * service has to see every token of every chat whether or not anyone is
 * listening: a caller whose connection drops mid-reply reconnects to a chat
 * nobody is watching, and the text written in the gap exists nowhere else.
 * `message-chunk` is never persisted — the transcript only gets the finished
 * row — so the in-flight buffer kept here is the only copy until it lands.
 *
 * THE CURSOR is stateless on purpose. Each frame's SSE `id` encodes the last
 * transcript row the caller has been sent plus how many characters of each
 * in-flight row it holds. A reconnect replays rows after that id from the
 * transcript on disk and then the unsent tail of each buffer, so it survives a
 * server restart (rows are on disk; a buffer that died with the process
 * belonged to a turn that will never finish anyway). A per-server ring buffer
 * of sequence numbers would have answered a post-restart reconnect with
 * nothing better than "start over".
 */
import {
  INTEGRATION_STREAM_REPLAY_MAX,
  type ChatMessage,
  type ChatMessageKind,
  type ChatStatus,
  type IntegrationStreamEvents,
  type IntegrationStreamRow,
  type WsServerEvent,
} from "@dispatch/shared";
import type { EventBus } from "../bus.js";
import type { Store } from "../store/index.js";
import { AT_REST, ChatSettleWatcher } from "./chat-settle.js";
import { readFault } from "../store/read-fault.js";

/* ---------------------------------------------------------------- limits */

/**
 * Per channel, per in-flight row. A runaway generation must not grow server
 * memory without bound for a buffer that exists only to serve reconnects;
 * past this the live deltas still flow, and a reconnect simply gets the
 * finished row when it lands instead of the tail it missed.
 */
const MAX_BUFFER_CHARS = 2_000_000;

/** A tool_result's preview — enough to say what came back, not the payload. */
const PREVIEW_CHARS = 300;
/** A tool_use label's target — one readable line. */
const LABEL_TARGET_CHARS = 120;

/* ----------------------------------------------------------- live events */

/** What the service fans out to a chat's connections. */
export type ChatStreamLive =
  | { type: "row"; row: ChatMessage }
  | { type: "delta"; messageId: string; channel: "text" | "thinking"; offset: number; delta: string }
  | { type: "status"; status: IntegrationStreamEvents["status"] }
  | { type: "settled"; status: ChatStatus }
  | { type: "deleted" };

interface RowBuffer {
  text: string;
  thinking: string;
  /** Characters SEEN per channel — the offset of the next delta, even past the cap. */
  textLen: number;
  thinkingLen: number;
}

/** A read-only view of one in-flight row's buffered text. */
export interface InflightRow {
  messageId: string;
  text: string;
  thinking: string;
}

export interface ChatStreamDeps {
  bus: EventBus;
  store: Pick<Store, "readMessages">;
  /** Live broker status; also what the settle rule re-reads. */
  getStatus?(chatId: string): ChatStatus | undefined;
  hasPendingWork?(chatId: string): boolean;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  settleMs?: number;
}

type Listener = (evt: ChatStreamLive) => void;

interface Admitted {
  chatId: string;
  close: () => void;
}

export class ChatStreamService {
  private readonly buffers = new Map<string, Map<string, RowBuffer>>();
  private readonly listeners = new Map<string, Set<Listener>>();
  /** The newest `chat-status` frame per chat, for a connection's opening snapshot. */
  private readonly lastStatus = new Map<string, IntegrationStreamEvents["status"]>();
  /** Open streams per caller key, oldest first. */
  private readonly admitted = new Map<string, Admitted[]>();
  private readonly settle: ChatSettleWatcher;
  private off?: () => void;

  constructor(private readonly deps: ChatStreamDeps) {
    this.settle = new ChatSettleWatcher({
      getStatus: deps.getStatus,
      hasPendingWork: deps.hasPendingWork,
      setTimer: deps.setTimer,
      clearTimer: deps.clearTimer,
      settleMs: deps.settleMs,
      onSettled: (chatId, status) => this.fan(chatId, { type: "settled", status }),
    });
  }

  get store(): Pick<Store, "readMessages"> {
    return this.deps.store;
  }

  start(): void {
    if (this.off) return;
    this.off = this.deps.bus.subscribe((evt) => this.onEvent(evt));
  }

  /** Stop listening and end every open stream (server close). */
  dispose(): void {
    this.off?.();
    this.off = undefined;
    this.settle.dispose();
    for (const list of [...this.admitted.values()]) for (const a of [...list]) a.close();
    this.admitted.clear();
  }

  /* ------------------------------------------------------------ fan-out */

  listen(chatId: string, fn: Listener): () => void {
    let set = this.listeners.get(chatId);
    if (!set) this.listeners.set(chatId, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.listeners.delete(chatId);
    };
  }

  private fan(chatId: string, evt: ChatStreamLive): void {
    const set = this.listeners.get(chatId);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(evt);
      } catch {
        // One broken socket must not stop the frame reaching the others.
      }
    }
  }

  private onEvent(evt: WsServerEvent): void {
    switch (evt.type) {
      case "message-chunk": {
        let rows = this.buffers.get(evt.chatId);
        if (!rows) this.buffers.set(evt.chatId, (rows = new Map()));
        let buf = rows.get(evt.messageId);
        if (!buf) rows.set(evt.messageId, (buf = { text: "", thinking: "", textLen: 0, thinkingLen: 0 }));
        // Offset BEFORE the append: it is where this delta starts.
        const offset = evt.channel === "text" ? buf.textLen : buf.thinkingLen;
        if (evt.channel === "text") {
          if (buf.text.length + evt.delta.length <= MAX_BUFFER_CHARS) buf.text += evt.delta;
          buf.textLen += evt.delta.length;
        } else {
          if (buf.thinking.length + evt.delta.length <= MAX_BUFFER_CHARS) buf.thinking += evt.delta;
          buf.thinkingLen += evt.delta.length;
        }
        this.fan(evt.chatId, { type: "delta", messageId: evt.messageId, channel: evt.channel, offset, delta: evt.delta });
        return;
      }
      case "chat-message": {
        const rows = this.buffers.get(evt.chatId);
        if (rows) {
          // The finished row supersedes its buffer; a `result` is turn end, and
          // a row whose final frame never came (an interrupt) must not linger.
          if (evt.message.kind === "result") this.buffers.delete(evt.chatId);
          else rows.delete(evt.message.id);
          if (rows.size === 0) this.buffers.delete(evt.chatId);
        }
        this.fan(evt.chatId, { type: "row", row: evt.message });
        return;
      }
      case "chat-status": {
        const status: IntegrationStreamEvents["status"] = {
          status: evt.status,
          blockedOnHuman: evt.status === "awaiting-input",
          ...(evt.activity
            ? {
                activity: {
                  state: evt.activity.state,
                  ...(evt.activity.label ? { label: evt.activity.label } : {}),
                  ...(evt.activity.toolName ? { toolName: evt.activity.toolName } : {}),
                  ...(evt.activity.target ? { target: evt.activity.target } : {}),
                },
              }
            : {}),
          ...(evt.queued !== undefined ? { queued: evt.queued } : {}),
          ...(evt.pending !== undefined ? { pending: evt.pending } : {}),
        };
        this.lastStatus.set(evt.chatId, status);
        // At rest is the end of every buffer — but NOT `awaiting-input`: a
        // turn parked on a permission prompt is still the same turn.
        if (AT_REST.has(evt.status)) this.buffers.delete(evt.chatId);
        this.settle.onStatus(evt.chatId, evt.status);
        this.fan(evt.chatId, { type: "status", status });
        return;
      }
      case "chat-deleted":
        this.buffers.delete(evt.chatId);
        this.lastStatus.delete(evt.chatId);
        this.settle.drop(evt.chatId);
        this.fan(evt.chatId, { type: "deleted" });
        return;
    }
  }

  /* ------------------------------------------------------------- reading */

  /** In-flight rows of one chat, oldest first. */
  inflight(chatId: string): InflightRow[] {
    const rows = this.buffers.get(chatId);
    if (!rows) return [];
    return [...rows].map(([messageId, b]) => ({ messageId, text: b.text, thinking: b.thinking }));
  }

  /** One in-flight row's buffer, or undefined once it has landed. */
  buffered(chatId: string, messageId: string): InflightRow | undefined {
    const b = this.buffers.get(chatId)?.get(messageId);
    return b ? { messageId, text: b.text, thinking: b.thinking } : undefined;
  }

  /** The opening status snapshot: the live status, with the last frame's detail when it agrees. */
  status(chatId: string, fallback: ChatStatus): IntegrationStreamEvents["status"] {
    const live = this.deps.getStatus?.(chatId);
    const last = this.lastStatus.get(chatId);
    if (live === undefined) return last ?? { status: fallback, blockedOnHuman: fallback === "awaiting-input" };
    if (last && last.status === live) return last;
    return { status: live, blockedOnHuman: live === "awaiting-input" };
  }

  /* ----------------------------------------------------------- admission */

  /**
   * Admit one stream for `key` (a token id, or a user). At the cap, a stream
   * the same caller already holds on the SAME chat is ended to make room —
   * that is a reconnect whose dead predecessor the server has not noticed yet,
   * and refusing it would lock a crashed client out until TCP gave up.
   * Otherwise refused.
   */
  admit(key: string, chatId: string, max: number, close: () => void): { release: () => void } | null {
    const list = this.admitted.get(key) ?? [];
    if (list.length >= max) {
      const stale = list.find((a) => a.chatId === chatId);
      if (!stale) return null;
      stale.close();
      // `close` releases synchronously; re-read in case it did not.
      const idx = list.indexOf(stale);
      if (idx >= 0) list.splice(idx, 1);
    }
    const entry: Admitted = { chatId, close };
    list.push(entry);
    this.admitted.set(key, list);
    return {
      release: () => {
        const cur = this.admitted.get(key);
        if (!cur) return;
        const idx = cur.indexOf(entry);
        if (idx >= 0) cur.splice(idx, 1);
        if (cur.length === 0) this.admitted.delete(key);
      },
    };
  }

  /** Open streams for a caller key (tests, diagnostics). */
  openCount(key: string): number {
    return this.admitted.get(key)?.length ?? 0;
  }
}

/* ---------------------------------------------------------------- cursor */

interface CursorState {
  /** Chat the cursor was issued for. */
  c: string;
  /** Last transcript row sent, or null when the transcript was empty. */
  r: string | null;
  /** In-flight rows: [messageId, text chars held, thinking chars held]. */
  d?: [string, number, number][];
}

export function encodeStreamCursor(state: CursorState): string {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
}

/** Parse a cursor, or null when it is not one of ours. */
export function decodeStreamCursor(raw: string): CursorState | null {
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!v || typeof v !== "object") return null;
    const o = v as Record<string, unknown>;
    if (typeof o.c !== "string" || !(o.r === null || typeof o.r === "string")) return null;
    const d = Array.isArray(o.d)
      ? o.d.filter(
          (e): e is [string, number, number] =>
            Array.isArray(e) && typeof e[0] === "string" && Number.isInteger(e[1]) && Number.isInteger(e[2]) &&
            (e[1] as number) >= 0 && (e[2] as number) >= 0,
        )
      : undefined;
    return { c: o.c, r: o.r as string | null, ...(d?.length ? { d } : {}) };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------ connection */

export type StreamSend = <K extends keyof IntegrationStreamEvents>(
  event: K,
  data: IntegrationStreamEvents[K],
  id: string,
) => void;

export interface StreamConnectionOptions {
  chatId: string;
  /** Status to report when the broker has no live session for the chat. */
  fallbackStatus: ChatStatus;
  thinking: boolean;
  kinds: ReadonlySet<string>;
  send: StreamSend;
  /** Called on `chat-deleted`, after the `end` frame. */
  onEnd(): void;
}

/**
 * One caller's position in one chat's stream. Holds the replay/live seam: it
 * listens BEFORE reading the transcript, queues what arrives meanwhile, and
 * drains the queue only after the replay — dropping rows the replay already
 * sent and the characters of each in-flight row the caller already holds. That
 * is the whole of "no gaps, no duplicates".
 */
export class ChatStreamConnection {
  private lastRowId: string | null = null;
  /** messageId → characters sent per channel. */
  private readonly held = new Map<string, { text: number; thinking: number }>();
  /** Rows sent during the replay — the dedupe set for the queued live rows. */
  private replayed: Set<string> | null = new Set();
  private queue: ChatStreamLive[] | null = [];
  private off: (() => void) | null = null;
  private ended = false;

  constructor(
    private readonly svc: ChatStreamService,
    private readonly opts: StreamConnectionOptions,
  ) {}

  /** The cursor as of everything sent so far — the next frame's `id`. */
  cursor(): string {
    const d: [string, number, number][] = [...this.held].map(([m, h]) => [m, h.text, h.thinking]);
    return encodeStreamCursor({ c: this.opts.chatId, r: this.lastRowId, ...(d.length ? { d } : {}) });
  }

  /**
   * Start: listen, then replay from `resume` (a `Last-Event-ID`) or from just
   * after `afterRowId`, then go live. Neither → from now.
   */
  async open(resume?: { cursor?: string; afterRowId?: string }): Promise<void> {
    const { chatId } = this.opts;
    this.off = this.svc.listen(chatId, (evt) => (this.queue ? this.queue.push(evt) : this.handle(evt)));

    let wanted: CursorState | null = null;
    let reset: IntegrationStreamEvents["reset"]["reason"] | null = null;
    if (resume?.cursor) {
      wanted = decodeStreamCursor(resume.cursor);
      if (!wanted || wanted.c !== chatId) {
        wanted = null;
        reset = "bad-cursor";
      }
    } else if (resume?.afterRowId) {
      wanted = { c: chatId, r: resume.afterRowId };
    }

    // One more than the cap, so "the whole transcript fits" is decidable.
    const tail = await this.svc.store.readMessages(chatId, { limit: INTEGRATION_STREAM_REPLAY_MAX + 1 }).catch(readFault("transcript", { chatId }, []));
    if (this.ended) return;
    const head = tail.at(-1)?.id ?? null;
    const wholeTranscript = tail.length <= INTEGRATION_STREAM_REPLAY_MAX;
    let replay: ChatMessage[] = [];
    if (wanted) {
      if (wanted.r === null) {
        if (wholeTranscript) replay = tail;
        else reset = "too-far-behind";
      } else {
        const idx = tail.findIndex((r) => r.id === wanted!.r);
        if (idx >= 0) replay = tail.slice(idx + 1);
        // Not in a tail that IS the whole transcript: the id was never here.
        // Not in a truncated tail: probably older than the replay window.
        else reset = wholeTranscript ? "cursor-not-found" : "too-far-behind";
      }
    }
    const resumed = wanted !== null && reset === null;
    if (resumed) {
      this.lastRowId = wanted!.r;
      // Only offsets for rows still being written. One for a row that is
      // neither in flight nor about to be replayed died with a restart or an
      // interrupt, and carrying it would grow every later id. (A row that
      // finishes during the replay drops its own entry as it is sent.)
      const live = new Set(this.svc.inflight(chatId).map((r) => r.messageId));
      const replaying = new Set(replay.map((r) => r.id));
      for (const [m, text, thinking] of wanted!.d ?? []) {
        if (live.has(m) || replaying.has(m)) this.held.set(m, { text, thinking });
      }
    } else {
      this.lastRowId = head;
    }

    this.opts.send("ready", { chatId, lastRowId: this.lastRowId, resumed }, this.cursor());
    if (reset) this.opts.send("reset", { reason: reset, lastRowId: head }, this.cursor());
    for (const row of replay) this.sendRow(row);

    this.opts.send("status", this.svc.status(chatId, this.opts.fallbackStatus), this.cursor());

    // The unsent tail of every row still being written. A row the replay
    // already delivered whole is not in flight any more.
    for (const row of this.svc.inflight(chatId)) {
      if (this.replayed?.has(row.messageId)) continue;
      const h = this.held.get(row.messageId) ?? { text: 0, thinking: 0 };
      this.held.set(row.messageId, h);
      if (row.text.length > h.text) {
        const offset = h.text;
        h.text = row.text.length;
        this.opts.send("delta", { messageId: row.messageId, channel: "text", offset, delta: row.text.slice(offset) }, this.cursor());
      }
      if (this.opts.thinking && row.thinking.length > h.thinking) {
        const offset = h.thinking;
        h.thinking = row.thinking.length;
        this.opts.send("delta", { messageId: row.messageId, channel: "thinking", offset, delta: row.thinking.slice(offset) }, this.cursor());
      }
    }

    const queued = this.queue ?? [];
    this.queue = null;
    for (const evt of queued) {
      if (this.ended) return;
      this.handle(evt);
    }
    // Past the seam every live row is new; the set would only grow.
    this.replayed = null;
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.off?.();
    this.off = null;
    this.queue = null;
  }

  private handle(evt: ChatStreamLive): void {
    if (this.ended) return;
    switch (evt.type) {
      case "row":
        if (this.replayed?.has(evt.row.id)) return;
        this.sendRow(evt.row);
        return;
      case "delta":
        this.sendDelta(evt);
        return;
      case "status":
        if (AT_REST.has(evt.status.status)) this.held.clear();
        this.opts.send("status", evt.status, this.cursor());
        return;
      case "settled":
        this.opts.send("settled", { status: evt.status }, this.cursor());
        return;
      case "deleted":
        this.opts.send("end", { reason: "deleted" }, this.cursor());
        this.close();
        this.opts.onEnd();
        return;
    }
  }

  private sendRow(row: ChatMessage): void {
    this.lastRowId = row.id;
    this.replayed?.add(row.id);
    this.held.delete(row.id);
    if (row.kind === "result") this.held.clear();
    // A row outside `kinds` still moves the cursor — the next frame's id carries
    // it, so a reconnect does not replay rows the caller asked not to see.
    if (!this.opts.kinds.has(row.kind)) return;
    this.opts.send("row", streamRow(row, { thinking: this.opts.thinking }), this.cursor());
  }

  private sendDelta(evt: Extract<ChatStreamLive, { type: "delta" }>): void {
    if (evt.channel === "thinking" && !this.opts.thinking) return;
    // A delta for a row this caller has already been sent whole.
    if (this.replayed?.has(evt.messageId)) return;
    const h = this.held.get(evt.messageId) ?? { text: 0, thinking: 0 };
    this.held.set(evt.messageId, h);
    const have = h[evt.channel];
    const end = evt.offset + evt.delta.length;
    if (end <= have) return;
    let offset = have;
    let delta: string;
    if (evt.offset <= have) {
      delta = evt.delta.slice(have - evt.offset);
    } else {
      // Characters between what the caller holds and this delta. Fill them
      // from the buffer when it still has them; otherwise the gap is real (a
      // buffer past its cap) and the finished row will close it.
      const buf = this.svc.buffered(this.opts.chatId, evt.messageId);
      const text = buf ? buf[evt.channel] : "";
      if (text.length >= end) delta = text.slice(have, end);
      else {
        offset = evt.offset;
        delta = evt.delta;
      }
    }
    h[evt.channel] = end;
    this.opts.send("delta", { messageId: evt.messageId, channel: evt.channel, offset, delta }, this.cursor());
  }
}

/* ------------------------------------------------------------ projection */

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Input fields that name what a tool is acting on, most specific first. */
const TARGET_KEYS = [
  "file_path",
  "notebook_path",
  "path",
  "command",
  "pattern",
  "query",
  "url",
  "description",
  "subject",
  "title",
  "name",
  "prompt",
] as const;

/**
 * `Read: src/app.ts`, `Bash: pnpm test`, `dispatch-chat/chat_send` — the
 * tool and what it is acting on. An MCP name is shown as `server/tool`: the
 * `mcp__` mangling is Dispatch's wire format, not something a reader wants.
 */
export function toolLabel(name: string, input: Record<string, unknown> | undefined): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  const shown = mcp ? `${mcp[1]}/${mcp[2]}` : name;
  for (const key of TARGET_KEYS) {
    const v = input?.[key];
    if (typeof v === "string" && v.trim()) return `${shown}: ${clip(oneLine(v), LABEL_TARGET_CHARS)}`;
  }
  return shown;
}

function contentText(content: unknown): string {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : ""))
      .filter(Boolean)
      .join("\n");
  }
  try {
    return JSON.stringify(content) ?? "";
  } catch {
    return "";
  }
}

/** A transcript row as the stream sends it. */
export function streamRow(row: ChatMessage, opts: { thinking: boolean }): IntegrationStreamRow {
  const out: IntegrationStreamRow = { id: row.id, kind: row.kind, ts: row.ts };
  if (row.turn !== undefined) out.turn = row.turn;
  switch (row.kind) {
    case "user":
      if (row.text !== undefined) out.text = row.text;
      if (row.origin) out.origin = row.origin;
      if (row.channel?.name) out.sender = row.channel.name;
      else if (row.peer) out.sender = row.peer.title ?? row.peer.chatId;
      if (row.steering) out.steering = true;
      break;
    case "assistant":
      out.text = row.text;
      if (opts.thinking && row.thinking) out.thinking = row.thinking;
      if (row.model) out.model = row.model;
      if (row.subagentType) out.subagentType = row.subagentType;
      if (row.parentToolUseId) out.parentToolUseId = row.parentToolUseId;
      break;
    case "tool_use":
      out.toolUseId = row.toolUseId;
      out.name = row.name;
      out.label = toolLabel(row.name, row.input);
      if (row.subagentType) out.subagentType = row.subagentType;
      if (row.parentToolUseId) out.parentToolUseId = row.parentToolUseId;
      break;
    case "tool_result": {
      out.toolUseId = row.toolUseId;
      if (row.name) out.name = row.name;
      out.ok = row.ok;
      if (row.isError) out.isError = true;
      if (row.durationMs !== undefined) out.durationMs = row.durationMs;
      const preview = contentText(row.content).trim();
      if (preview) out.preview = clip(preview, PREVIEW_CHARS);
      if (row.parentToolUseId) out.parentToolUseId = row.parentToolUseId;
      break;
    }
    case "result":
      out.subtype = row.subtype;
      out.isError = row.isError;
      if (row.durationMs !== undefined) out.durationMs = row.durationMs;
      if (row.result) out.result = row.result;
      break;
    case "system":
      out.subtype = row.subtype;
      if (row.text) out.text = row.text;
      break;
    case "permission":
      out.name = row.toolName;
      out.decision = row.decision;
      out.label = toolLabel(row.toolName, row.input);
      break;
    case "notice":
      out.level = row.level;
      out.text = row.text;
      break;
    case "task_status":
      out.status = row.status;
      if (row.summary) out.summary = row.summary;
      if (row.toolUseId) out.toolUseId = row.toolUseId;
      break;
  }
  return out;
}

/** Parse a `kinds` query value; unknown kinds are reported, not ignored. */
export function parseStreamKinds(
  raw: string | undefined,
  valid: readonly ChatMessageKind[],
  fallback: readonly ChatMessageKind[],
): { kinds: Set<string> } | { unknown: string[] } {
  const named = (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (named.length === 0) return { kinds: new Set(fallback) };
  const unknown = named.filter((k) => !(valid as readonly string[]).includes(k));
  if (unknown.length) return { unknown };
  return { kinds: new Set(named) };
}
