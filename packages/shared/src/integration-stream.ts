/**
 * THE CHAT STREAM — `GET /api/integration/chats/:id/stream`, a Server-Sent
 * Events read of ONE chat for a caller outside the browser.
 *
 * Exists because nothing else on the integration surface can show a reply as
 * it is written. `message-chunk` is excluded from webhooks by decision (a
 * delivery row per token), the event feed records only settled facts, and the
 * WebSocket takes a browser session's ticket. A connector that wanted live
 * text could only poll `GET chats/:id/messages`, and polling spends the
 * 60-requests-a-minute budget a token has for everything else. An open stream
 * is ONE request against that budget, however long it runs.
 *
 * Shared so a TypeScript client can type the frames it parses; the server
 * builds every payload from these interfaces.
 */
import type { ChatStatus } from "./common.js";
import type { ChatMessageKind } from "./messages.js";

/** Open streams one token (or one signed-in user) may hold at once. */
export const INTEGRATION_STREAM_MAX_PER_TOKEN = 8;

/**
 * How often an idle stream writes an SSE comment. Below the 30 s inactivity
 * timeout HAProxy and most proxies default to, with room to spare: a stream
 * that went quiet for one long tool call must not be reaped by the proxy and
 * cost the caller a reconnect.
 */
export const INTEGRATION_STREAM_HEARTBEAT_MS = 15_000;

/**
 * The longest one stream stays open before the server ends it with
 * `end { reason: "max-age" }`. The caller reconnects with `Last-Event-ID` and
 * loses nothing. The point is to bound how long a socket can outlive a
 * credential: the gate authenticates a request once, on the way in, and an
 * OAuth access token is replaced hourly.
 */
export const INTEGRATION_STREAM_MAX_AGE_MS = 60 * 60_000;

/**
 * The most transcript rows a reconnect replays. A cursor further behind than
 * this gets `reset` instead, and the caller re-reads with `GET …/messages`:
 * streaming thousands of rows down an event stream is a worse transcript read
 * than the paged route built for it.
 */
export const INTEGRATION_STREAM_REPLAY_MAX = 500;

/** The `retry:` the server sends first — a reconnecting EventSource waits this long. */
export const INTEGRATION_STREAM_RETRY_MS = 3_000;

/** Row kinds sent when the caller names none. `system` rows are session plumbing. */
export const INTEGRATION_STREAM_DEFAULT_KINDS: readonly ChatMessageKind[] = [
  "user",
  "assistant",
  "tool_use",
  "tool_result",
  "result",
  "permission",
  "notice",
  "task_status",
];

/**
 * One transcript row, compacted for a reader that is not rendering Dispatch's
 * UI. Prose is whole; tool payloads are a one-line `label` / `preview` — the
 * full row is `GET chats/:id/messages?after=<previous id>` away.
 */
export interface IntegrationStreamRow {
  id: string;
  kind: ChatMessageKind;
  ts: number;
  turn?: number;
  /** Set on a row a subagent produced: the `toolUseId` of the call that spawned it. */
  parentToolUseId?: string;
  /** user / assistant / notice: the whole text. */
  text?: string;
  /** assistant, only on a stream opened with `thinking=true`. */
  thinking?: string;
  /** user: absent means the human typed it. */
  origin?: "human" | "channel" | "peer";
  /** user: the integration's or the peer chat's display name. */
  sender?: string;
  /** user: queued mid-turn to steer the agent. */
  steering?: boolean;
  model?: string;
  subagentType?: string;
  /** tool_use / tool_result: the pair's correlation key. */
  toolUseId?: string;
  /** tool_use / tool_result: the tool's name. permission: the tool asked about. */
  name?: string;
  /** tool_use: the tool and its target in one line — `Read: src/app.ts`, `Bash: pnpm test`. */
  label?: string;
  /** tool_result: whether the call succeeded. */
  ok?: boolean;
  isError?: boolean;
  durationMs?: number;
  /** tool_result: the head of what the tool returned. */
  preview?: string;
  /** result / system: the SDK subtype (`success`, `error_during_execution`, …). */
  subtype?: string;
  /** result: the turn's final text, when the provider reported one. */
  result?: string;
  /** permission: how the prompt was resolved. */
  decision?: "allow" | "deny" | "pending";
  /** notice: severity. */
  level?: "info" | "warn" | "error";
  /** task_status: how a background task ended. */
  status?: "completed" | "failed" | "stopped";
  summary?: string;
}

/** Every event the stream sends, by its SSE `event:` name. */
export interface IntegrationStreamEvents {
  /** First frame of every connection: where the stream starts. */
  ready: { chatId: string; lastRowId: string | null; resumed: boolean };
  /**
   * The cursor could not be honoured — unknown, from another chat, or more than
   * {@link INTEGRATION_STREAM_REPLAY_MAX} rows behind. Re-read the transcript
   * with `GET …/messages`; the stream carries on from NOW.
   */
  reset: { reason: "cursor-not-found" | "too-far-behind" | "bad-cursor"; lastRowId: string | null };
  /**
   * Generated text for an in-flight assistant row. `offset` is where `delta`
   * starts in that row's text (per channel), so a caller can apply deltas
   * idempotently; the server never sends the same characters twice on one
   * cursor. When the `row` with this `messageId` arrives, it SUPERSEDES the
   * deltas — replace the buffer with `row.text`.
   */
  delta: { messageId: string; channel: "text" | "thinking"; offset: number; delta: string };
  /** A transcript row was written. Rows are append-only: one id, one frame. */
  row: IntegrationStreamRow;
  /**
   * The chat's live status. `blockedOnHuman` is `status === "awaiting-input"`:
   * a permission prompt or question card is waiting on a person.
   */
  status: {
    status: ChatStatus;
    blockedOnHuman: boolean;
    activity?: { state: string; label?: string; toolName?: string; target?: string };
    /** Messages handed to the agent mid-turn it has not read yet. */
    queued?: number;
    /** Messages held until this turn settles. */
    pending?: number;
  };
  /**
   * The turn is over — the chat stayed at rest past the settle window with
   * nothing queued. A raw `status: idle` can precede a queued message's turn by
   * milliseconds; this cannot. Once per turn.
   */
  settled: { status: ChatStatus };
  /** The server is closing this stream. Reconnect with `Last-Event-ID` unless the reason says otherwise. */
  end: {
    reason: "max-age" | "shutdown" | "superseded" | "slow-consumer" | "unauthorized" | "deleted";
  };
}

export type IntegrationStreamEventName = keyof IntegrationStreamEvents;
