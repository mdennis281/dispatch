/**
 * One stream socket to one page of the agent's browser — frames in, input out.
 * Protocol: `shared/src/browser-preview.ts`.
 *
 * Frames never go through React state: a busy page sends dozens a second, and
 * re-rendering the viewer for each would be the slowest part of the pipeline.
 * They are decoded off the main thread (`createImageBitmap`) and handed to
 * `onFrame`, which draws them; only a CHANGE of page size reaches state, for
 * the layout and the resolution readout. Decoding is latest-wins — a frame
 * that arrives while the previous one is still decoding replaces any frame
 * waiting behind it — so a slow device shows fewer frames, never stale ones.
 *
 * The socket exists only while `active` (the viewer is mounted AND its tab is
 * visible). Losing the network reconnects with backoff; the server closing it
 * on purpose (page gone, nothing to attach to) does not — that is the viewer's
 * cue to re-probe and pick what to show next.
 *
 * Control resets with every socket: the server starts each one as a pure
 * viewer, and a reconnect does not quietly hand the agent's browser back to a
 * human who may have walked away. `control` here is the SERVER's echo, never
 * an optimistic guess — the toggle shows what is actually being enforced.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  BROWSER_PREVIEW_CLOSE,
  decodeBrowserPreviewFrame,
  type BrowserMcpServer,
  type BrowserPreviewClientMessage,
  type BrowserPreviewFrameHeader,
  type BrowserPreviewServerMessage,
  type BrowserPreviewTarget,
} from "@dispatch/shared";
import { sessionFetch, useAuth } from "../../stores/auth.js";

export type StreamPhase = "connecting" | "live" | "paused" | "ended";

export interface StreamState {
  phase: StreamPhase;
  /** This socket's control, as the server last confirmed it. */
  control: boolean;
  /** Why the screencast is held (`paused`). */
  pausedReason?: string;
  /** Why the server closed the stream (`ended`). */
  endedReason?: string;
  /** The close code (`ended`) — 4404 nothing to attach to, 4410 the page went away. */
  endedCode?: number;
  /** The newest frame's geometry; changes only when the page is resized. */
  header?: BrowserPreviewFrameHeader;
  /** The newest frame's pixel size (aspect source — see lib/browserPreview `pageSize`). */
  image?: { width: number; height: number };
  /** The last refusal the server sent (input with control off, a bad message). */
  lastError?: string;
}

export interface StreamFrame {
  bitmap: ImageBitmap;
  header: BrowserPreviewFrameHeader;
}

const TICKET_TIMEOUT_MS = 10_000;
const MAX_BACKOFF_MS = 10_000;

async function fetchTicket(signal: AbortSignal): Promise<string | undefined> {
  if (!useAuth.getState().status?.enabled) return undefined;
  const res = await sessionFetch("/api/auth/ws-ticket", { method: "POST", signal });
  if (!res.ok) throw new Error("unable to authorize the preview stream");
  return ((await res.json()) as { ticket: string }).ticket;
}

export function streamUrl(chatId: string, server: BrowserMcpServer, targetId: string, ticket?: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const path = `/api/chats/${encodeURIComponent(chatId)}/browser/${encodeURIComponent(server)}/${encodeURIComponent(targetId)}/stream`;
  return `${proto}//${location.host}${path}${ticket ? `?ticket=${encodeURIComponent(ticket)}` : ""}`;
}

/**
 * Fold one server message into the stream state. Pure, so the state machine
 * the viewer's overlays hang off is testable without a socket.
 */
export function reduceStreamMessage(state: StreamState, msg: BrowserPreviewServerMessage): StreamState {
  switch (msg.type) {
    case "ready":
      // `live` waits for the first frame; ready only means attached.
      return { ...state, control: msg.control };
    case "control":
      return { ...state, control: msg.on };
    case "paused":
      return { ...state, phase: "paused", pausedReason: msg.reason };
    case "resumed":
      return { ...state, phase: state.header ? "live" : "connecting", pausedReason: undefined };
    case "error":
      return { ...state, lastError: msg.message };
    case "closed":
      return { ...state, phase: "ended", endedReason: msg.reason, control: false };
    case "targets":
      return state;
  }
}

export function useBrowserStream(opts: {
  chatId: string;
  server: BrowserMcpServer;
  targetId: string;
  active: boolean;
  /** Bump to reconnect after an `ended` stream (the viewer's Reconnect). */
  attempt?: number;
  onFrame: (frame: StreamFrame) => void;
  onTargets: (targets: BrowserPreviewTarget[]) => void;
}): StreamState & {
  send: (msg: BrowserPreviewClientMessage) => void;
  setControl: (on: boolean) => void;
} {
  const { chatId, server, targetId, active, attempt = 0 } = opts;
  // The state is OWNED by one socket: `key` names the page and attempt it
  // describes. A message the old socket delivers after the page has changed
  // (the `closed` for the page we just left arrives right behind the
  // `targets` that moved us on) is dropped, and a render in which the target
  // has changed but the effect has not yet re-run reads "connecting" — never
  // the last page's `ended` paired with the next page's id.
  const key = `${chatId}\u0000${server}\u0000${targetId}\u0000${attempt}\u0000${active}`;
  const [owned, setOwned] = useState<{ key: string; state: StreamState }>({ key, state: { phase: "connecting", control: false } });
  const state: StreamState = owned.key === key ? owned.state : { phase: "connecting", control: false };
  const socketRef = useRef<WebSocket | null>(null);
  // Read through refs so a parent's inline callbacks don't reopen the socket.
  const onFrameRef = useRef(opts.onFrame);
  onFrameRef.current = opts.onFrame;
  const onTargetsRef = useRef(opts.onTargets);
  onTargetsRef.current = opts.onTargets;

  useEffect(() => {
    const myKey = key;
    const setState = (next: StreamState | ((s: StreamState) => StreamState)): void =>
      setOwned((o) => {
        if (disposed) return o;
        const base = o.key === myKey ? o.state : { phase: "connecting" as const, control: false };
        const state = typeof next === "function" ? next(base) : next;
        return state === base && o.key === myKey ? o : { key: myKey, state };
      });
    let disposed = false;
    setState({ phase: "connecting", control: false });
    if (!active) return;

    let socket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let backoff = 1000;
    // One per attempt: a ticket fetch that timed out aborts ITS controller, and
    // a shared one would fail every retry after it instantly.
    let abort: AbortController | null = null;

    // Latest-wins decode (see the module docblock).
    let decoding = false;
    let waiting: { header: BrowserPreviewFrameHeader; jpeg: Uint8Array } | null = null;
    let shown: { w: number; h: number; dw: number; dh: number; top: number } | null = null;
    const decode = (frame: { header: BrowserPreviewFrameHeader; jpeg: Uint8Array }): void => {
      if (decoding) {
        waiting = frame;
        return;
      }
      decoding = true;
      // Copy out of the socket's buffer: a Blob over a subarray view would
      // keep the whole message alive, and `slice` is what Blob wants anyway.
      createImageBitmap(new Blob([frame.jpeg.slice()], { type: "image/jpeg" }))
        .then((bitmap) => {
          if (disposed) {
            bitmap.close();
            return;
          }
          const h = frame.header;
          const changed =
            !shown ||
            shown.w !== bitmap.width ||
            shown.h !== bitmap.height ||
            shown.dw !== h.deviceWidth ||
            shown.dh !== h.deviceHeight ||
            shown.top !== h.offsetTop;
          shown = { w: bitmap.width, h: bitmap.height, dw: h.deviceWidth, dh: h.deviceHeight, top: h.offsetTop };
          onFrameRef.current({ bitmap, header: h });
          setState((s) => {
            const phase = s.phase === "connecting" ? "live" : s.phase;
            if (!changed && phase === s.phase) return s;
            return { ...s, phase, header: h, image: { width: bitmap.width, height: bitmap.height } };
          });
        })
        .catch(() => {
          /* a corrupt frame is skipped; the next one replaces it */
        })
        .finally(() => {
          decoding = false;
          const next = waiting;
          waiting = null;
          if (next && !disposed) decode(next);
        });
    };

    const open = async (): Promise<void> => {
      let ticket: string | undefined;
      const attempt = new AbortController();
      abort = attempt;
      try {
        const timer = setTimeout(() => attempt.abort(), TICKET_TIMEOUT_MS);
        ticket = await fetchTicket(attempt.signal).finally(() => clearTimeout(timer));
      } catch {
        if (!disposed) scheduleRetry();
        return;
      }
      if (disposed) return;
      const ws = new WebSocket(streamUrl(chatId, server, targetId, ticket));
      ws.binaryType = "arraybuffer";
      socket = ws;
      socketRef.current = ws;
      let endedReason: string | undefined;

      ws.onmessage = (ev) => {
        // A socket being torn down still delivers what was already queued —
        // typically the `closed` for the page we just moved OFF. Folded into
        // the next socket's state it read as "the stream closed" on a page
        // that was streaming fine.
        if (disposed) return;
        if (ev.data instanceof ArrayBuffer) {
          const frame = decodeBrowserPreviewFrame(ev.data);
          if (frame) decode(frame);
          return;
        }
        let msg: BrowserPreviewServerMessage;
        try {
          msg = JSON.parse(String(ev.data)) as BrowserPreviewServerMessage;
        } catch {
          return;
        }
        if (msg.type === "ready") backoff = 1000;
        if (msg.type === "targets") onTargetsRef.current(msg.targets);
        if (msg.type === "closed") endedReason = msg.reason;
        setState((s) => reduceStreamMessage(s, msg));
      };

      ws.onclose = (ev) => {
        if (socketRef.current === ws) socketRef.current = null;
        if (disposed) return;
        const deliberate =
          ev.code === BROWSER_PREVIEW_CLOSE.notFound ||
          ev.code === BROWSER_PREVIEW_CLOSE.gone ||
          ev.code === 4401 ||
          endedReason !== undefined;
        if (deliberate) {
          setState((s) => ({
            ...s,
            phase: "ended",
            control: false,
            endedCode: ev.code,
            endedReason: endedReason ?? s.endedReason ?? (ev.reason || "the stream closed"),
          }));
          return;
        }
        // The network, or the server restarting: keep the last frame up and
        // try again. Control is gone with the socket.
        setState((s) => ({ ...s, phase: "connecting", control: false }));
        scheduleRetry();
      };
    };

    const scheduleRetry = (): void => {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => void open(), backoff);
      backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
    };

    void open();
    return () => {
      disposed = true;
      abort?.abort();
      clearTimeout(retryTimer);
      waiting = null;
      if (socketRef.current === socket) socketRef.current = null;
      // Closing one still CONNECTING logs "closed before the connection is
      // established" on every quick page switch; let it open, then close it.
      const ws = socket;
      if (ws?.readyState === WebSocket.CONNECTING) ws.onopen = () => ws.close(1000, "viewer closed");
      else ws?.close(1000, "viewer closed");
    };
    // `key` is exactly these deps.
  }, [key]);

  const send = useCallback((msg: BrowserPreviewClientMessage) => {
    const ws = socketRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }, []);

  const setControl = useCallback((on: boolean) => send({ type: "control", on }), [send]);

  return { ...state, send, setControl };
}
