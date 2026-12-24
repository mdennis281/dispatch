/**
 * The live view of the agent's browser — the body of both the side pane and
 * the pop-out window. One page at a time, drawn at the agent's resolution and
 * aspect, scaled down to fit (never up), with a Take-control toggle that is
 * always there and always starts off.
 *
 * WHAT CONTROL MEANS. With it on, pointer and keyboard input on the frame are
 * sent to the agent's real browser — the one its next tool call will look at.
 * The page is the subject and the chrome stays quiet: control on is the
 * toggle's pressed look plus a 1px accent outline on the frame, and a strip
 * appears only when there is something to say (see `viewerStrip`) — the
 * agent's request, or the agent genuinely acting while you drive.
 * Keys go to the page only while the frame has focus; while it does, nothing
 * reaches Dispatch's own shortcuts (the handlers stop the event before the
 * window listener in stores/keybinds sees it). Holding Escape is the way out
 * the page cannot take: a tap of Escape is the page's, a hold is ours.
 *
 * Protocol: shared/src/browser-preview.ts. Pure mappings: lib/browserPreview.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type MutableRefObject,
} from "react";
import {
  CornerDownLeft,
  Delete,
  Globe,
  Hand,
  Info,
  MonitorOff,
  MousePointerClick,
  PauseCircle,
  RefreshCw,
  Server,
  Unplug,
} from "lucide-react";
import type { BrowserMcpServer, BrowserPreviewClientMessage, BrowserPreviewTarget } from "@dispatch/shared";
import { cn } from "../../lib/cn.js";
import {
  BROWSER_SERVER_LABEL,
  ClickCounter,
  fitFrame,
  keyMessage,
  modifiersOf,
  mouseButton,
  mouseButtons,
  pageAddress,
  pageSize,
  pasteMessages,
  resolveSelection,
  targetLabel,
  toPagePoint,
  viewerStrip,
  wheelDeltaPx,
  type BrowserSelection,
} from "../../lib/browserPreview.js";
import { useBrowserPreview } from "../../stores/browserPreview.js";
import { useChats } from "../../stores/chats.js";
import { Button } from "../ui/Button.js";
import { Kbd } from "../ui/Kbd.js";
import { Select } from "../ui/Select.js";
import { Spinner } from "../ui/Spinner.js";
import { useBrowserStream, type StreamFrame, type StreamState } from "./useBrowserStream.js";
import { BothDrivingStrip, RequestStrip } from "./ViewerStrip.js";

/** How long Escape must be held to let go of the page. */
const ESC_HOLD_MS = 700;

function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
  useEffect(() => {
    const on = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return visible;
}

/** The selection a surface is showing, for its host's title. */
export function useBrowserSelection(
  chatId: string,
  server: BrowserMcpServer | null,
  targetId: string | null,
  strictServer = false,
): BrowserSelection {
  const status = useBrowserPreview((s) => s.status[chatId]);
  return useMemo(() => resolveSelection(status, server, targetId, { strictServer }), [status, server, targetId, strictServer]);
}

export function BrowserSurface({
  chatId,
  server: wantServer,
  targetId: wantTarget,
  onPick,
  strictServer = false,
}: {
  chatId: string;
  server: BrowserMcpServer | null;
  targetId: string | null;
  onPick: (server: BrowserMcpServer, targetId: string | null) => void;
  /** Stay on `server` even when it is not live (the pop-out window is FOR one server). */
  strictServer?: boolean;
}) {
  const sel = useBrowserSelection(chatId, wantServer, wantTarget, strictServer);
  const request = useBrowserPreview((s) => s.controlRequests[chatId]);
  const chatStatus = useChats((s) => s.byId[chatId]?.status);
  const visible = usePageVisible();
  const [attempt, setAttempt] = useState(0);
  // Set when the server ended the stream on purpose but the page it was on is
  // still there. Holds the server's reason itself: `stuck` turns the socket
  // off, which re-keys the stream's state, so `stream.endedReason` is gone by
  // the time the notice renders.
  const [stuck, setStuck] = useState<{ reason?: string } | null>(null);
  const everLive = useRef(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // Never probed (a pop-out window, or a pane opened before the chat's own
  // probe answered): ask once. Everything after that is event-driven.
  const unknown = sel.kind === "unknown";
  useEffect(() => {
    if (unknown) void useBrowserPreview.getState().probe(chatId);
  }, [chatId, unknown]);

  const live = sel.kind === "live" ? sel : null;
  const server = live?.server ?? wantServer ?? "playwright";
  const targetId = live?.target.id ?? "";
  if (live) everLive.current = true;

  const onFrame = useCallback(({ bitmap }: StreamFrame) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas && ctx) {
      if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
      if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
      ctx.drawImage(bitmap, 0, 0);
    }
    bitmap.close();
  }, []);

  const onTargets = useCallback(
    (targets: BrowserPreviewTarget[]) => useBrowserPreview.getState().setTargets(chatId, server, targets),
    [chatId, server],
  );

  const stream = useBrowserStream({
    chatId,
    server,
    targetId,
    active: !!live && visible && stuck === null,
    attempt,
    onFrame,
    onTargets,
  });

  // Handing the browser back ends the human's turn at the wheel. Left on,
  // control kept routing stray clicks and keys into the page the agent had
  // just resumed driving — the both-driving strip, right after "Done".
  // Keyed on the request CLEARING rather than on this viewer's own button:
  // the hand-back may come from the chat card, or another tab, and only
  // `permission-resolved` reaches every viewer. Only the toggle is dropped;
  // Take control stays available to switch straight back on.
  const requestKey = request ? (request.requestId ?? request.reason) : null;
  const lastRequestKey = useRef(requestKey);
  const controlRef = useRef(stream.control);
  controlRef.current = stream.control;
  const setControlRef = useRef(stream.setControl);
  setControlRef.current = stream.setControl;
  useEffect(() => {
    const had = lastRequestKey.current;
    lastRequestKey.current = requestKey;
    if (had !== null && requestKey === null && controlRef.current) setControlRef.current(false);
  }, [requestKey]);

  // Another page (or none): the last page's pixels must not stand in for it.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    canvas?.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    setStuck(null);
  }, [server, targetId]);

  // The server closed the stream on purpose. Re-probe and let the selection
  // move on — to the agent's next tab, or to "no browser". If the probe says
  // the very page we were on is still there, reconnecting would only loop;
  // say what happened and offer the retry instead.
  const ended = stream.phase === "ended";
  const endedReason = useRef<string | undefined>(undefined);
  endedReason.current = stream.endedReason;
  useEffect(() => {
    if (!ended) return;
    const reason = endedReason.current;
    let live = true;
    void useBrowserPreview
      .getState()
      .probe(chatId)
      .then((status) => {
        if (!live) return;
        const next = resolveSelection(status ?? undefined, wantServer, wantTarget, { strictServer });
        if (next.kind === "live" && next.server === server && next.target.id === targetId) setStuck({ reason });
      });
    return () => {
      live = false;
    };
  }, [ended, chatId, server, targetId, wantServer, wantTarget, strictServer]);

  // A browser shutting down loses its pages before its port: the stream's
  // last word is an empty page list, and a probe in that instant still finds
  // Chrome answering — so the viewer said "browser up, no page" over a
  // browser that was gone a second later (an agent's `browser_close`, or a
  // session ending with no `chat-browser` to correct it). One follow-up
  // probe settles it. Once, on entering the state — not a poll.
  const noPage = sel.kind === "no-page";
  useEffect(() => {
    if (!noPage) return;
    const t = setTimeout(() => void useBrowserPreview.getState().probe(chatId), 2000);
    return () => clearTimeout(t);
  }, [noPage, chatId]);

  // A page closing under us moves to the next one (the selection falls to
  // the first remaining page); say so, or the switch looks like a glitch.
  const [movedFrom, setMovedFrom] = useState<string | null>(null);
  const lastTarget = useRef<string | null>(null);
  useEffect(() => {
    const prev = lastTarget.current;
    lastTarget.current = live ? live.target.id : null;
    if (!live || !prev || prev === live.target.id) return;
    if (live.targets.some((t) => t.id === prev)) return; // the human picked another page
    setMovedFrom(prev);
  }, [live]);
  // Its own effect: `live` is rebuilt on every status change (a retitle, the
  // new stream's first `targets`), and a timer living in that effect was
  // cancelled by the re-run, which then returned early — banner forever.
  useEffect(() => {
    if (!movedFrom) return;
    const t = setTimeout(() => setMovedFrom(null), 5000);
    return () => clearTimeout(t);
  }, [movedFrom]);

  const retry = () => {
    setStuck(null);
    setAttempt((n) => n + 1);
  };

  const controlOn = stream.control && !!live && !stuck;
  const canControl = !!live && !stuck && (stream.phase === "live" || stream.phase === "paused");
  const strip = viewerStrip({ controlOn, request, chatStatus });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar
        sel={sel}
        stream={stream}
        onPick={onPick}
        controlOn={controlOn}
        canControl={canControl}
        requested={!!request}
        onToggleControl={() => stream.setControl(!stream.control)}
      />
      {/* Here as well as on the chat card: on a phone this viewer is a
          full-screen sheet, and the card is behind it. */}
      {strip.kind === "request" && <RequestStrip chatId={chatId} reason={strip.reason} requestId={strip.requestId} />}
      {strip.kind === "both-driving" && <BothDrivingStrip />}
      <div className="relative flex min-h-0 flex-1 bg-inset">
        {live ? (
          <Frame
            canvasRef={canvasRef}
            stream={stream}
            controlOn={controlOn}
            bothDriving={strip.kind === "both-driving"}
            onRelease={() => stream.setControl(false)}
          />
        ) : null}
        {/* Floats over the frame rather than pushing it down: it is gone in
            five seconds, and a strip that comes and goes rescales the page
            twice under the human's pointer. */}
        {movedFrom && live && (
          <div
            role="status"
            className="pointer-events-none absolute left-1/2 top-2 z-20 flex max-w-[calc(100%-1rem)] -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-surface/95 px-3 py-1 text-xs text-muted shadow-md"
          >
            <Info aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">The page you were watching closed — now showing &ldquo;{targetLabel(live.target)}&rdquo;.</span>
          </div>
        )}
        <Overlay sel={sel} stream={stream} stuck={stuck} everLive={everLive.current} onRetry={retry} chatId={chatId} />
      </div>
      {controlOn && <TouchKeyboard send={stream.send} />}
    </div>
  );
}

/* ---------------------------------------------------------------- toolbar */

function Toolbar({
  sel,
  stream,
  onPick,
  controlOn,
  canControl,
  requested,
  onToggleControl,
}: {
  sel: BrowserSelection;
  stream: StreamState;
  onPick: (server: BrowserMcpServer, targetId: string | null) => void;
  controlOn: boolean;
  canControl: boolean;
  requested: boolean;
  onToggleControl: () => void;
}) {
  const servers = sel.kind === "unknown" || sel.kind === "absent" ? [] : sel.servers;
  const live = sel.kind === "live" ? sel : null;
  const header = live ? stream.header : undefined;
  // ONE row that never wraps: the address truncates, the extras drop out as
  // the pane narrows (container queries — the pane, not the window, is what
  // gets narrow), and the control button is always at the right edge.
  return (
    <div className="@container/bbar shrink-0 border-b border-line">
      <div className="flex h-10 items-center gap-1.5 px-2">
        {servers.length > 1 && sel.kind !== "unknown" && sel.kind !== "absent" && (
          <Select<BrowserMcpServer>
            label="Browser"
            leftIcon={<Server className="size-3" />}
            size="md"
            className="shrink-0"
            value={sel.server}
            onChange={(s) => onPick(s, null)}
            options={servers.map((s) => ({
              value: s.server,
              label: BROWSER_SERVER_LABEL[s.server],
              hint: s.state === "live" ? `${s.targets.length} page${s.targets.length === 1 ? "" : "s"}` : s.state === "remote" ? "remote" : "no browser",
            }))}
          />
        )}
        {live && live.targets.length > 1 ? (
          <Select<string>
            label="Page"
            leftIcon={<Globe className="size-3" />}
            size="md"
            width={320}
            className="min-w-0 max-w-[18rem]"
            value={live.target.id}
            onChange={(id) => onPick(live.server, id)}
            options={live.targets.map((t) => ({ value: t.id, label: targetLabel(t), hint: pageAddress(t.url).main }))}
          />
        ) : live ? (
          <Address url={live.target.url} />
        ) : null}
        <span className="ml-auto flex shrink-0 items-center gap-2.5 pl-1">
          {/* With control on, the Esc hint outranks the resolution: it is the
              one way out the page can't take. Not on touch — no Esc there. */}
          {controlOn && (
            <span className="flex items-center gap-1 whitespace-nowrap text-2xs text-faint @max-sm/bbar:hidden pointer-coarse:hidden">
              Hold <Kbd>Esc</Kbd> to release
            </span>
          )}
          {header && (
            <span
              className={cn(
                "cm-mono !text-2xs text-faint @max-sm/bbar:hidden",
                controlOn && "@max-2xl/bbar:pointer-fine:hidden",
              )}
              title="The page's size in the agent's browser"
            >
              {Math.round(header.deviceWidth)}×{Math.round(header.deviceHeight)}
            </span>
          )}
          <Button
            size="sm"
            variant={!controlOn && requested ? "primary" : "default"}
            aria-pressed={controlOn}
            disabled={!canControl && !controlOn}
            onClick={onToggleControl}
            leftIcon={controlOn ? <Hand /> : <MousePointerClick />}
            title={
              controlOn
                ? "Stop sending your clicks and keys to the agent's browser (or hold Esc on the page)"
                : "Send your clicks and keys to the agent's browser"
            }
            className={cn(
              // `aria-pressed:` rather than plain classes: `cn` is clsx, not a
              // merge, so plain ones lose to the variant's own on CSS order.
              "aria-pressed:border-accent-line aria-pressed:bg-accent-ghost aria-pressed:text-accent-hi aria-pressed:hover:border-accent",
              requested && !controlOn && "cm-anim-ring",
            )}
          >
            {controlOn ? "Stop control" : "Take control"}
          </Button>
        </span>
      </div>
    </div>
  );
}

/**
 * The page's address as the toolbar shows it: host bright, path dim, and a
 * short name instead of a raw `data:`/`blob:`/`about:` URL. The whole URL is
 * the tooltip.
 */
function Address({ url }: { url: string }) {
  const a = pageAddress(url);
  if (!a.main) return <span className="min-w-0 flex-1" />;
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5 px-1 text-xs" title={a.full}>
      <Globe aria-hidden className="size-3 shrink-0 text-faint" />
      <span className="min-w-0 truncate">
        <span className="text-secondary">{a.main}</span>
        {a.rest && <span className="text-faint">{a.rest}</span>}
      </span>
    </span>
  );
}

/* ------------------------------------------------------------------ frame */

function Frame({
  canvasRef,
  stream,
  controlOn,
  bothDriving,
  onRelease,
}: {
  canvasRef: MutableRefObject<HTMLCanvasElement | null>;
  stream: StreamState & { send: (msg: BrowserPreviewClientMessage) => void };
  controlOn: boolean;
  /** The agent is acting too: the outline takes the warn colour, as the strip does. */
  bothDriving: boolean;
  onRelease: () => void;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const focusRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [focused, setFocused] = useState(false);
  const { header, image, send } = stream;

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => {
      const r = entry!.contentRect;
      setBox({ w: r.width, h: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const page = header ? pageSize(header, image ?? null) : null;
  const shown = page ? fitFrame(box.w, box.h, page.width, page.height) : { width: 0, height: 0 };

  // Turning control on puts the keyboard on the page straight away — the
  // toggle was the click, there is no reason to make them click again.
  useEffect(() => {
    if (controlOn) focusRef.current?.focus({ preventScroll: true });
  }, [controlOn]);

  /* -------- pointer -------- */
  const clicks = useRef(new ClickCounter());
  const pressed = useRef(false);
  // Where the canvas was when the current press began. A press is mapped
  // through ONE rect from down to up: on a phone the bottom nav coming back
  // (focus leaving the touch text row) moved the frame 52px mid-tap, so the
  // `up` landed 178 page px below the `down` and the page saw no click.
  const pressRect = useRef<DOMRect | null>(null);
  const pendingMove = useRef<BrowserPreviewClientMessage | null>(null);
  const raf = useRef(0);
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  const point = (e: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current;
    if (!canvas || !header) return null;
    const r = pressRect.current ?? canvas.getBoundingClientRect();
    return toPagePoint(e.clientX - r.left, e.clientY - r.top, r.width, header);
  };

  const flushMove = () => {
    raf.current = 0;
    const m = pendingMove.current;
    pendingMove.current = null;
    if (m) send(m);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!controlOn) return;
    pressRect.current = e.currentTarget.getBoundingClientRect();
    const p = point(e);
    if (!p) {
      pressRect.current = null;
      return;
    }
    e.preventDefault();
    // Not on touch: there is no keyboard for the frame to take, and pulling
    // focus off the touch text row would drop the soft keyboard (and move
    // the layout) for nothing.
    if (e.pointerType !== "touch") focusRef.current?.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    pressed.current = true;
    const button = mouseButton(e.button);
    const clickCount = clicks.current.press(e.timeStamp, p.x, p.y, button);
    // A move first: pages track hover, and a press with no preceding move at
    // that point lands on whatever the LAST move left hovered.
    flushMove();
    send({ type: "mouse", event: "move", ...p, buttons: 0, modifiers: modifiersOf(e) });
    send({ type: "mouse", event: "down", ...p, button, buttons: mouseButtons(e.buttons), clickCount, modifiers: modifiersOf(e) });
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!controlOn) return;
    // A touch only moves while pressed; a hover move from a finger is noise.
    if (e.pointerType === "touch" && !pressed.current) return;
    const p = point(e);
    if (!p) return;
    pendingMove.current = { type: "mouse", event: "move", ...p, buttons: mouseButtons(e.buttons), modifiers: modifiersOf(e) };
    if (!raf.current) raf.current = requestAnimationFrame(flushMove);
  };

  const release = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!pressed.current) return;
    pressed.current = false;
    const p = point(e);
    pressRect.current = null;
    if (!p) return;
    flushMove();
    send({
      type: "mouse",
      event: "up",
      ...p,
      button: mouseButton(e.button < 0 ? 0 : e.button),
      buttons: mouseButtons(e.buttons),
      clickCount: clicks.current.current,
      modifiers: modifiersOf(e),
    });
  };

  // Wheel needs a NON-passive listener to keep the Dispatch page from
  // scrolling along with the agent's.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !controlOn || !header) return;
    const onWheel = (e: WheelEvent) => {
      const p = point(e);
      if (!p) return;
      e.preventDefault();
      send({ type: "mouse", event: "wheel", ...p, ...wheelDeltaPx(e, header.deviceHeight), modifiers: modifiersOf(e) });
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
    // `point` reads only refs and `header`, so it is covered without being listed.
  }, [canvasRef, controlOn, header, send]);

  /* -------- keyboard -------- */
  const down = useRef(new Map<string, BrowserPreviewClientMessage>());
  const escTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const escFired = useRef(false);

  const releaseKeys = () => {
    // Keys still held when focus leaves would stay down in the agent's page —
    // a stuck Shift there turns its next typed word into capitals.
    for (const msg of down.current.values()) if (msg.type === "key") send({ ...msg, event: "up", text: undefined });
    down.current.clear();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!controlOn) return;
    // Paste: let the browser raise its `paste` event, which is the only way to
    // read the clipboard without a permission prompt. Not forwarded as keys.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "v") {
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      if (e.repeat) return;
      escFired.current = false;
      escTimer.current = setTimeout(() => {
        escTimer.current = null;
        escFired.current = true;
        send({ type: "key", event: "up", key: "Escape", code: "Escape", keyCode: 27 });
        down.current.delete("Escape");
        releaseKeys();
        onRelease();
        focusRef.current?.blur();
      }, ESC_HOLD_MS);
    }
    const msg = keyMessage(e.nativeEvent, "down");
    if (!msg) return;
    if (!e.repeat) down.current.set(e.code || e.key, msg);
    send(msg);
  };

  const onKeyUp = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!controlOn) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      if (escTimer.current) clearTimeout(escTimer.current);
      escTimer.current = null;
      if (escFired.current) return;
    }
    const msg = keyMessage(e.nativeEvent, "up");
    down.current.delete(e.code || e.key);
    if (msg) send(msg);
  };

  const onPaste = (e: ReactClipboardEvent<HTMLDivElement>) => {
    if (!controlOn) return;
    e.preventDefault();
    e.stopPropagation();
    for (const m of pasteMessages(e.clipboardData.getData("text/plain"))) send(m);
  };

  useEffect(() => {
    if (!controlOn) releaseKeys();
  }, [controlOn]);

  return (
    <div
      ref={boxRef}
      className="absolute inset-0 flex items-center justify-center overflow-hidden p-2 sm:p-3"
    >
      <div
        ref={focusRef}
        tabIndex={controlOn ? 0 : -1}
        aria-label={controlOn ? "The agent's browser — your keys go to the page. Hold Escape to stop." : "The agent's browser"}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onPaste={onPaste}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          releaseKeys();
        }}
        className={cn(
          "relative shrink-0 rounded-[3px] bg-white shadow-[0_1px_3px_rgba(0,0,0,0.3)] outline-none ring-1",
          !controlOn ? "ring-line" : bothDriving ? "ring-warn" : "ring-accent",
        )}
        style={{ width: shown.width || undefined, height: shown.height || undefined }}
      >
        <canvas
          ref={canvasRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={release}
          onPointerCancel={release}
          onContextMenu={(e) => controlOn && e.preventDefault()}
          className={cn(
            "block size-full rounded-[3px]",
            // `none` while in control: a finger on the frame is the agent's
            // mouse, and must not also pan or zoom the Dispatch page.
            controlOn && "touch-none",
          )}
        />
        {controlOn && !focused && (
          <Button
            onClick={() => focusRef.current?.focus({ preventScroll: true })}
            // Not on touch: keys come from the TouchKeyboard row there, so the
            // frame is never focused and this would sit over the page for
            // good — and tapping it would pull focus off the text row.
            className="absolute bottom-2 left-1/2 -translate-x-1/2 bg-surface/95 shadow-md pointer-coarse:hidden"
          >
            Click the page to type into it
          </Button>
        )}
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- overlays */

function Overlay({
  sel,
  stream,
  stuck,
  everLive,
  onRetry,
  chatId,
}: {
  sel: BrowserSelection;
  stream: StreamState;
  stuck: { reason?: string } | null;
  everLive: boolean;
  onRetry: () => void;
  chatId: string;
}) {
  const reprobe = () => void useBrowserPreview.getState().probe(chatId);
  if (sel.kind === "unknown") return <Notice busy title="Looking for the agent's browser…" />;
  if (sel.kind === "absent")
    return everLive ? (
      <Notice icon={<Unplug />} title="The session ended" body="The agent's session finished, and its browser closed with it." />
    ) : (
      <Notice
        icon={<MonitorOff />}
        title="No browser in this chat"
        body="The agent hasn't opened a browser here, or its session has ended."
        action={<Button size="sm" leftIcon={<RefreshCw />} onClick={reprobe}>Check again</Button>}
      />
    );
  if (sel.kind === "remote")
    return (
      <Notice
        icon={<Server />}
        title="Running on another machine"
        body={`${BROWSER_SERVER_LABEL[sel.server]} runs where this chat's terminals do, and its browser can't be watched from here.`}
      />
    );
  if (sel.kind === "no-browser")
    return (
      <Notice
        icon={<MonitorOff />}
        title="No browser open right now"
        body={`${BROWSER_SERVER_LABEL[sel.server]} is running, but the agent has no browser open. It shows here when it opens one.`}
        action={<Button size="sm" leftIcon={<RefreshCw />} onClick={reprobe}>Check again</Button>}
      />
    );
  if (sel.kind === "no-page")
    return (
      <Notice
        icon={<MonitorOff />}
        title="Page closed"
        body="The agent's browser is up, but has no page open."
        action={<Button size="sm" leftIcon={<RefreshCw />} onClick={reprobe}>Check again</Button>}
      />
    );
  if (stuck)
    return (
      <Notice
        dim
        icon={<Unplug />}
        title="The stream closed"
        body={stuck.reason ? `The server said: ${stuck.reason}.` : undefined}
        action={<Button size="sm" leftIcon={<RefreshCw />} onClick={onRetry}>Reconnect</Button>}
      />
    );
  if (stream.phase === "paused")
    return (
      <Notice
        dim
        icon={<PauseCircle />}
        title="Paused while the agent measures performance"
        body="A live view would skew a trace or Lighthouse audit, so frames stop until it finishes."
      />
    );
  if (stream.phase === "connecting" || stream.phase === "ended")
    return <Notice busy dim={!!stream.header} title={stream.header ? "Reconnecting…" : "Connecting to the browser…"} />;
  return null;
}

function Notice({
  icon,
  title,
  body,
  action,
  busy,
  dim,
}: {
  icon?: ReactNode;
  title: string;
  body?: string;
  action?: ReactNode;
  busy?: boolean;
  /** Over a frame: dim it rather than hide it. */
  dim?: boolean;
}) {
  return (
    <div
      className={cn(
        "absolute inset-0 z-10 flex items-center justify-center p-6",
        dim ? "bg-surface/70 backdrop-blur-[1px]" : "bg-inset",
      )}
    >
      <div role="status" className="flex max-w-sm flex-col items-center gap-2 text-center">
        {busy ? (
          <Spinner size={18} className="text-muted" />
        ) : icon ? (
          <span className="flex size-10 items-center justify-center rounded-lg border border-line bg-panel-2 text-muted [&_svg]:size-5">
            {icon}
          </span>
        ) : null}
        <p className="text-sm font-semibold text-primary">{title}</p>
        {body && <p className="text-xs text-muted">{body}</p>}
        {action}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------- touch typing */

/**
 * A phone has no physical keyboard to forward, and the frame is a canvas a
 * soft keyboard won't open for — so in control, a touch device gets a text
 * row: what is typed there is inserted into whatever the agent's page has
 * focused, plus the two keys a form needs that text can't express.
 */
function TouchKeyboard({ send }: { send: (msg: BrowserPreviewClientMessage) => void }) {
  const [coarse, setCoarse] = useState(false);
  const [text, setText] = useState("");
  useEffect(() => {
    const mq = window.matchMedia?.("(pointer: coarse)");
    if (!mq) return;
    setCoarse(mq.matches);
    const on = () => setCoarse(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  if (!coarse) return null;
  const press = (key: string, code: string, keyCode: number, withText?: string) => {
    send({ type: "key", event: "down", key, code, keyCode, ...(withText ? { text: withText } : {}) });
    send({ type: "key", event: "up", key, code, keyCode });
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    for (const m of pasteMessages(text)) send(m);
    setText("");
  };
  // The buttons must not take focus from the text field. On a phone, focus
  // leaving a field brings the bottom nav back (BottomNav's text-entry
  // standdown), which moves this whole row up 52px between the tap's
  // mousedown and its mouseup — so the mouseup landed on a nav button and
  // Send's click (and the form submit) never happened. Keeping focus also
  // keeps the soft keyboard up for the next thing to type.
  const keepFocus = (e: ReactMouseEvent) => e.preventDefault();
  return (
    <form onSubmit={submit} className="flex shrink-0 items-center gap-1.5 border-t border-line px-2 py-1.5">
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Type into the page…"
        enterKeyHint="send"
        className="h-8 min-w-0 flex-1 rounded-sm border border-line bg-inset px-2 text-base text-primary outline-none focus:border-accent-line"
      />
      <Button size="md" type="submit" disabled={!text} onMouseDown={keepFocus}>
        Send
      </Button>
      <Button size="md" type="button" aria-label="Backspace" onMouseDown={keepFocus} onClick={() => press("Backspace", "Backspace", 8)}>
        <Delete className="size-4" />
      </Button>
      <Button size="md" type="button" aria-label="Enter" onMouseDown={keepFocus} onClick={() => press("Enter", "Enter", 13, "\r")}>
        <CornerDownLeft className="size-4" />
      </Button>
    </form>
  );
}
