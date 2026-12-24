/**
 * BROWSER LIVE PREVIEW — watch (and, on request, drive) the headless browser
 * an agent is driving through the bundled `playwright` / `chrome-devtools` MCP
 * servers. Protocol and rationale: `packages/shared/src/browser-preview.ts`.
 *
 * THE HARD CONSTRAINT: the agent loses nothing. Its server still launches its
 * own Chrome over its own pipe; the shim merely opened one extra loopback
 * `--remote-debugging-port` and recorded it in `<owner dir>/preview-<server>.json`
 * (see "LIVE PREVIEW" in `mcp/lazy-browser-shim.mjs`). This service is a
 * SECOND CDP client on that port, and everything it can say to the browser goes
 * through one allowlisted `send` ({@link CdpSocket.send}). Any failure here
 * costs the preview, never the agent's browser.
 *
 * NOTHING RESIDENT. No socket to Chrome, no screencast and no target polling
 * unless at least one viewer is connected; the last viewer leaving stops the
 * screencast and closes the socket. A screencast of an animated page costs
 * real encode CPU on a box already running several software-rasterized
 * Chromes (project memory `playwright-mcp-chrome-burns-cpu-on-swiftshader`).
 *
 * PRESENCE. The `chat-browser` hint for the chat header is driven off the bus:
 * a tool call on one of the two servers coming back, with a local descriptor
 * on disk, raises it; the session ending clears it. No polling either.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BROWSER_MCP_SERVERS,
  BROWSER_PREVIEW_CDP_METHODS,
  encodeBrowserPreviewFrame,
  type BrowserMcpServer,
  type BrowserPreviewCdpMethod,
  type BrowserPreviewClientMessage,
  type BrowserPreviewFrameHeader,
  type BrowserPreviewServerMessage,
  type BrowserPreviewServerStatus,
  type BrowserPreviewStatus,
  type BrowserPreviewTarget,
  type WsServerEvent,
} from "@dispatch/shared";
import type { EventBus } from "../bus.js";
import { browserOwnerDir, isBrowserMcpServer } from "./mcp/browser-mcp.js";
import { logger } from "../log.js";

/* ------------------------------------------------------------- descriptors */

/** What the shim writes. Field names are a contract with the `.mjs`. */
export interface PreviewDescriptor {
  v: 1;
  server: BrowserMcpServer;
  shimPid: number;
  startedAt: number;
  /** Loopback CDP port. Absent for a remote (placed) server. */
  port?: number;
  /** The real MCP server's pid. */
  pid?: number;
  remote?: true;
}

/** `<owner dir>/preview-<server>.json` — must match the shim's name. */
export function previewDescriptorPath(ownerDir: string, server: BrowserMcpServer): string {
  return join(ownerDir, `preview-${server}.json`);
}

/** Whether a pid is alive. Signal 0 tests without signalling, on Windows too. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists, we just may not signal it.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/* ---------------------------------------------------------------- CDP i/o */

/** Chrome's `/json/list` row, the fields we read. */
interface CdpListTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

async function fetchJson<T>(url: string, timeoutMs: number): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

const ALLOWED = new Set<string>(BROWSER_PREVIEW_CDP_METHODS);

/** Thrown by {@link CdpSocket.send} for a method outside the allowlist. */
export class CdpMethodNotAllowedError extends Error {
  constructor(method: string) {
    super(`CDP method not allowed by the browser preview: ${method}`);
  }
}

/**
 * One CDP websocket to one page target — the ONLY way this service talks to
 * the agent's browser, and therefore the one place the method allowlist is
 * enforced. Uses Node's global WebSocket (undici); no dependency.
 */
export class CdpSocket {
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
  private readonly closers = new Set<() => void>();
  private closed = false;

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8"));
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const w = this.waiting.get(msg.id);
        this.waiting.delete(msg.id);
        if (!w) return;
        if (msg.error) w.reject(new Error(msg.error.message ?? "CDP error"));
        else w.resolve(msg.result);
        return;
      }
      if (msg.method) for (const fn of this.listeners) fn(msg.method, msg.params ?? {});
    });
    const onClose = () => {
      if (this.closed) return;
      this.closed = true;
      for (const w of this.waiting.values()) w.reject(new Error("CDP socket closed"));
      this.waiting.clear();
      for (const fn of this.closers) fn();
    };
    ws.addEventListener("close", onClose);
    ws.addEventListener("error", onClose);
  }

  static open(url: string, timeoutMs: number): Promise<CdpSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("CDP connect timed out"));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CdpSocket(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP connect failed"));
      });
    });
  }

  /** Send one allowlisted method. Anything else throws before a byte is written. */
  send<T = unknown>(method: BrowserPreviewCdpMethod, params: Record<string, unknown> = {}): Promise<T> {
    if (!ALLOWED.has(method)) return Promise.reject(new CdpMethodNotAllowedError(method));
    if (this.closed) return Promise.reject(new Error("CDP socket closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.waiting.delete(id);
        reject(err as Error);
      }
    });
  }

  onEvent(fn: (method: string, params: Record<string, unknown>) => void): void {
    this.listeners.add(fn);
  }

  onClose(fn: () => void): void {
    this.closers.add(fn);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* already gone */
    }
  }
}

/* ----------------------------------------------------------------- viewers */

/** What the route hands the service for one connected client socket. */
export interface PreviewViewer {
  sendJson(msg: BrowserPreviewServerMessage): void;
  /**
   * Send one encoded frame; call `drained` once it has left this process (the
   * socket's write callback). The screencast is acked to Chrome only when
   * every viewer has drained, so the slowest one sets the pace.
   */
  sendFrame(frame: Uint8Array, drained: () => void): void;
  close(code: number, reason: string): void;
}

/** Returned by {@link BrowserPreviewService.attach}; one per viewer. */
export interface PreviewViewerHandle {
  /** A client message for this viewer: control toggle or input. */
  receive(msg: BrowserPreviewClientMessage): void;
  /** The viewer's socket closed. Idempotent. */
  detach(): void;
}

interface ViewerState {
  viewer: PreviewViewer;
  control: boolean;
  seq: number;
}

/* ------------------------------------------------------------- JPEG sizing */

/**
 * Width/height from a JPEG's SOF marker. Used only for the PRIMING frame,
 * which comes from `Page.captureScreenshot` and so carries no screencast
 * metadata; the headless viewports both servers set run at DPR 1, where JPEG
 * pixels are CSS pixels. The first real screencast frame corrects it.
 */
export function jpegSize(buf: Uint8Array): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1]!;
    const len = (buf[i + 2]! << 8) | buf[i + 3]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (buf[i + 5]! << 8) | buf[i + 6]!, width: (buf[i + 7]! << 8) | buf[i + 8]! };
    }
    i += 2 + len;
  }
  return null;
}

/* -------------------------------------------------------------- attachment */

const MEASURING_REASON = "the agent is measuring performance; a live view would skew it";

const SCREENCAST_PARAMS = { format: "jpeg", quality: 70, everyNthFrame: 1 } as const;

/**
 * One CDP attachment to one page, shared by every viewer of that page. Lives
 * exactly as long as it has a viewer.
 */
class Attachment {
  readonly viewers = new Set<ViewerState>();
  private lastFrame: { header: Omit<BrowserPreviewFrameHeader, "seq">; jpeg: Uint8Array } | null = null;
  private paused = false;
  private pausedReason = "";
  private closed = false;
  private screencasting = false;

  constructor(
    readonly key: string,
    readonly chatId: string,
    readonly server: BrowserMcpServer,
    readonly targetId: string,
    private readonly cdp: CdpSocket,
    private readonly onEmpty: (a: Attachment) => void,
    private readonly log: (msg: string, err?: unknown) => void,
  ) {
    cdp.onEvent((method, params) => {
      if (method === "Page.screencastFrame") this.onFrame(params);
      // Chrome detaches every client when the target closes or crashes.
      else if (method === "Inspector.detached" || method === "Inspector.targetCrashed") {
        this.shutdown(String(params.reason ?? "the page went away"));
      }
    });
    cdp.onClose(() => this.shutdown("the browser closed"));
  }

  /** Start streaming. `paused` starts it held (a trace is in flight). */
  async start(paused: boolean, reason: string): Promise<void> {
    this.paused = paused;
    this.pausedReason = reason;
    if (!paused) await this.startScreencast();
  }

  private async startScreencast(): Promise<void> {
    if (this.screencasting || this.closed) return;
    this.screencasting = true;
    // A Playwright-launched page sends NO initial screencast frame while it is
    // idle — frames only follow a repaint — so a viewer would stare at nothing
    // until the agent did something. One screenshot primes it.
    void this.prime();
    await this.cdp.send("Page.startScreencast", { ...SCREENCAST_PARAMS }).catch((err) => {
      this.screencasting = false;
      this.log("startScreencast failed", err);
    });
  }

  private async prime(): Promise<void> {
    try {
      const shot = await this.cdp.send<{ data: string }>("Page.captureScreenshot", {
        format: "jpeg",
        quality: SCREENCAST_PARAMS.quality,
      });
      // A real frame may have landed first; it is better than this one.
      if (this.lastFrame || this.closed) return;
      const jpeg = Buffer.from(shot.data, "base64");
      const size = jpegSize(jpeg);
      if (!size) return;
      this.broadcast(
        {
          deviceWidth: size.width,
          deviceHeight: size.height,
          pageScaleFactor: 1,
          offsetTop: 0,
          scrollOffsetX: 0,
          scrollOffsetY: 0,
        },
        jpeg,
        () => {},
      );
    } catch (err) {
      this.log("priming screenshot failed", err);
    }
  }

  private onFrame(params: Record<string, unknown>): void {
    const sessionId = params.sessionId as number;
    const m = (params.metadata ?? {}) as Record<string, number>;
    const header = {
      deviceWidth: m.deviceWidth ?? 0,
      deviceHeight: m.deviceHeight ?? 0,
      pageScaleFactor: m.pageScaleFactor ?? 1,
      offsetTop: m.offsetTop ?? 0,
      scrollOffsetX: m.scrollOffsetX ?? 0,
      scrollOffsetY: m.scrollOffsetY ?? 0,
      ...(typeof m.timestamp === "number" ? { timestamp: m.timestamp } : {}),
    };
    const jpeg = Buffer.from(String(params.data ?? ""), "base64");
    // BACKPRESSURE: Chrome sends the next frame only after this one is acked.
    // Ack once every viewer has drained it, so a slow client throttles the
    // stream at the source instead of a queue growing in this process.
    this.broadcast(header, jpeg, () => {
      if (this.closed) return;
      void this.cdp.send("Page.screencastFrameAck", { sessionId })
        .catch(logger("browser-preview").swallow("screencast frame ack failed", undefined, { level: "debug" }));
    });
  }

  /** Fan one frame out; `allDrained` fires once, when every viewer has drained it. */
  private broadcast(header: Omit<BrowserPreviewFrameHeader, "seq">, jpeg: Uint8Array, allDrained: () => void): void {
    this.lastFrame = { header, jpeg };
    const targets = [...this.viewers];
    let left = targets.length;
    if (left === 0) {
      allDrained();
      return;
    }
    let fired = false;
    const one = () => {
      if (fired) return;
      if (--left <= 0) {
        fired = true;
        allDrained();
      }
    };
    for (const v of targets) {
      // Each viewer drains at most once, whether its write completes or it
      // detaches with the frame still in flight.
      let done = false;
      const drained = () => {
        if (done) return;
        done = true;
        pendingDrains.delete(drained);
        one();
      };
      const pendingDrains = this.inFlight.get(v) ?? new Set<() => void>();
      this.inFlight.set(v, pendingDrains);
      pendingDrains.add(drained);
      try {
        v.viewer.sendFrame(encodeBrowserPreviewFrame({ seq: ++v.seq, ...header }, jpeg), drained);
      } catch {
        drained();
      }
    }
  }

  /** Per-viewer drain callbacks still outstanding, released on detach. */
  private readonly inFlight = new Map<ViewerState, Set<() => void>>();

  addViewer(v: ViewerState): void {
    this.viewers.add(v);
    // `paused` is otherwise only sent on the TRANSITION, so a viewer that
    // joined mid-trace (or whose attachment started held) got frames from
    // nobody and no word why — the client sat on "connecting" until it ended.
    if (this.paused) v.viewer.sendJson({ type: "paused", reason: this.pausedReason });
    // A viewer joining a running stream gets the latest frame at once rather
    // than waiting for the page to repaint.
    if (this.lastFrame) {
      try {
        v.viewer.sendFrame(encodeBrowserPreviewFrame({ seq: ++v.seq, ...this.lastFrame.header }, this.lastFrame.jpeg), () => {});
      } catch {
        /* its socket's close listener detaches it */
      }
    }
  }

  removeViewer(v: ViewerState): void {
    if (!this.viewers.delete(v)) return;
    for (const drained of [...(this.inFlight.get(v) ?? [])]) drained();
    this.inFlight.delete(v);
    if (this.viewers.size === 0) this.onEmpty(this);
  }

  async setPaused(paused: boolean, reason: string): Promise<void> {
    if (this.closed || this.paused === paused) return;
    this.paused = paused;
    this.pausedReason = reason;
    for (const v of this.viewers) v.viewer.sendJson(paused ? { type: "paused", reason } : { type: "resumed" });
    if (paused) {
      if (!this.screencasting) return;
      this.screencasting = false;
      await this.cdp.send("Page.stopScreencast").catch(logger("browser-preview").swallow("screencast stop failed", undefined, { level: "debug" }));
    } else {
      await this.startScreencast();
    }
  }

  /** Forward one input message. The caller has already checked control. */
  async input(msg: BrowserPreviewClientMessage): Promise<void> {
    switch (msg.type) {
      case "mouse": {
        const type =
          msg.event === "move" ? "mouseMoved" : msg.event === "down" ? "mousePressed" : msg.event === "up" ? "mouseReleased" : "mouseWheel";
        const pressing = msg.event === "down" || msg.event === "up";
        await this.cdp.send("Input.dispatchMouseEvent", {
          type,
          x: msg.x,
          y: msg.y,
          button: msg.button ?? (pressing ? "left" : "none"),
          ...(msg.buttons !== undefined ? { buttons: msg.buttons } : {}),
          clickCount: msg.clickCount ?? (pressing ? 1 : 0),
          ...(msg.event === "wheel" ? { deltaX: msg.deltaX ?? 0, deltaY: msg.deltaY ?? 0 } : {}),
          ...(msg.modifiers !== undefined ? { modifiers: msg.modifiers } : {}),
        });
        return;
      }
      case "key": {
        // `keyDown` with text types it; `rawKeyDown` is a key with no text
        // (Enter, arrows), which is what the page sees for those natively.
        const type = msg.event === "up" ? "keyUp" : msg.text ? "keyDown" : "rawKeyDown";
        await this.cdp.send("Input.dispatchKeyEvent", {
          type,
          key: msg.key,
          ...(msg.code ? { code: msg.code } : {}),
          ...(msg.text && msg.event === "down" ? { text: msg.text, unmodifiedText: msg.text } : {}),
          ...(msg.keyCode !== undefined ? { windowsVirtualKeyCode: msg.keyCode, nativeVirtualKeyCode: msg.keyCode } : {}),
          ...(msg.modifiers !== undefined ? { modifiers: msg.modifiers } : {}),
        });
        return;
      }
      case "text":
        await this.cdp.send("Input.insertText", { text: msg.text });
        return;
      default:
        return;
    }
  }

  /** The page or browser went away: tell viewers, close them, release the socket. */
  shutdown(reason: string, code = 4410): void {
    if (this.closed) return;
    this.closed = true;
    for (const v of [...this.viewers]) {
      try {
        v.viewer.sendJson({ type: "closed", reason });
        v.viewer.close(code, reason.slice(0, 120));
      } catch {
        /* already closed */
      }
    }
    this.viewers.clear();
    this.inFlight.clear();
    this.onEmpty(this);
  }

  /** Last viewer gone: stop the screencast and drop the socket. */
  async release(): Promise<void> {
    this.closed = true;
    if (this.screencasting && !this.cdp.isClosed) {
      this.screencasting = false;
      await this.cdp.send("Page.stopScreencast").catch(logger("browser-preview").swallow("screencast stop failed", undefined, { level: "debug" }));
    }
    this.cdp.close();
  }
}

/* ----------------------------------------------------------------- service */

/**
 * Whether the browser on a descriptor's port is the one ITS server launched:
 * `ours` (a Chrome child of `descriptor.pid` was started with that port),
 * `absent` (no such process — the agent's browser is not running), or
 * `unknown` (no process table to ask). See {@link BrowserPreviewService.host}.
 */
export type BrowserProcessCheck = (d: PreviewDescriptor) => Promise<"ours" | "absent" | "unknown">;

export interface BrowserPreviewServiceOptions {
  bus?: Pick<EventBus, "subscribe" | "publish">;
  browserProcess?: BrowserProcessCheck;
  /** Per-chat owner dir; overridable for tests. */
  ownerDirOf?: (chatId: string) => string;
  /** Liveness probe budget per port. Short: the probe answers a click. */
  probeTimeoutMs?: number;
  /** How often the page list is re-read WHILE someone is watching. */
  targetPollMs?: number;
  isAlive?: (pid: number) => boolean;
  log?: (msg: string, err?: unknown) => void;
}

/** A live endpoint for one server, resolved from its descriptor. */
interface Endpoint {
  server: BrowserMcpServer;
  descriptor: PreviewDescriptor;
}

/** chrome-devtools tools whose numbers a viewer's encode load would skew. */
const MEASURING_TOOLS = new Set(["performance_start_trace", "lighthouse_audit"]);
const OPEN_TRACE = "open-trace";

function toolOf(name: string): string {
  const at = name.lastIndexOf("__");
  return at === -1 ? name : name.slice(at + 2);
}

export class BrowserPreviewService {
  private readonly ownerDirOf: (chatId: string) => string;
  private readonly probeTimeoutMs: number;
  private readonly targetPollMs: number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly log: (msg: string, err?: unknown) => void;
  private unsubscribe: (() => void) | null = null;

  /** key `${chatId}\0${server}\0${targetId}` → attachment. */
  private readonly attachments = new Map<string, Attachment>();
  /** Attachments still connecting, so two viewers arriving together share one. */
  private readonly connecting = new Map<string, Promise<Attachment | null>>();
  /** `${chatId}\0${server}` → page-list poller, alive only with viewers. */
  private readonly pollers = new Map<string, { timer: NodeJS.Timeout; last: string }>();

  /** Presence: chat → servers the header should advertise. */
  private readonly present = new Map<string, Set<BrowserMcpServer>>();
  /** tool_use id → server, for browser calls whose result hasn't come back. */
  private readonly pendingCalls = new Map<string, { chatId: string; server: BrowserMcpServer; tool: string; input: Record<string, unknown> }>();
  /** chat → tokens of measurements in flight (tool_use ids, or an open trace). */
  private readonly measuring = new Map<string, Set<string>>();

  constructor(private readonly opts: BrowserPreviewServiceOptions = {}) {
    this.ownerDirOf = opts.ownerDirOf ?? ((id) => browserOwnerDir(id));
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 800;
    this.targetPollMs = opts.targetPollMs ?? 1_500;
    this.isAlive = opts.isAlive ?? pidAlive;
    this.log = opts.log ??
      ((msg, err) => logger("browser-preview").warn(msg, err === undefined ? undefined : { err }));
  }

  start(): void {
    if (!this.opts.bus || this.unsubscribe) return;
    this.unsubscribe = this.opts.bus.subscribe((evt) => this.onBusEvent(evt));
  }

  async dispose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const p of this.pollers.values()) clearInterval(p.timer);
    this.pollers.clear();
    for (const a of [...this.attachments.values()]) a.shutdown("Dispatch is shutting down", 1001);
  }

  /* ----------------------------------------------------------- resolution */

  private async readDescriptor(chatId: string, server: BrowserMcpServer): Promise<PreviewDescriptor | null> {
    try {
      const raw = JSON.parse(await readFile(previewDescriptorPath(this.ownerDirOf(chatId), server), "utf8")) as PreviewDescriptor;
      if (raw?.v !== 1 || raw.server !== server || typeof raw.shimPid !== "number") return null;
      // A shim killed without running its exit handler leaves this behind;
      // its port may since belong to anything.
      if (!this.isAlive(raw.shimPid)) return null;
      if (!raw.remote && !(typeof raw.port === "number" && raw.port > 0 && raw.port < 65536)) return null;
      return raw;
    } catch {
      return null;
    }
  }

  private async endpoint(chatId: string, server: BrowserMcpServer): Promise<Endpoint | null> {
    const descriptor = await this.readDescriptor(chatId, server);
    return descriptor ? { server, descriptor } : null;
  }

  /**
   * Which loopback address the agent's browser is answering on, or null.
   *
   * Not simply `127.0.0.1`, because of what Chrome does when the port the
   * shim picked is taken by the time it binds (measured, Chrome 14x on
   * Windows): it logs `bind() returned an error`, FALLS BACK TO `[::1]:<port>`,
   * and the agent's browser runs normally on its pipe. Whatever squats
   * `127.0.0.1:<port>` would then answer — and if the squatter is another
   * CDP browser (another chat's), showing it would put a human's clicks into
   * the wrong agent's browser. So:
   *
   *   1. The process table must show a Chrome child of the descriptor's server
   *      launched with this port; otherwise the agent's browser is not up and
   *      nothing on that port is ours.
   *   2. Both addresses are probed. Exactly one CDP answer is ours; two means a
   *      collision we cannot attribute, and the preview declines rather than
   *      guess.
   */
  private async host(d: PreviewDescriptor): Promise<string | null> {
    const port = d.port!;
    const proc = await (this.opts.browserProcess?.(d) ?? Promise.resolve("unknown" as const)).catch(() => "unknown" as const);
    if (proc === "absent") return null;
    const answers = await Promise.all(
      ["127.0.0.1", "[::1]"].map(async (host) => {
        try {
          const v = await fetchJson<{ webSocketDebuggerUrl?: unknown }>(`http://${host}:${port}/json/version`, this.probeTimeoutMs);
          return typeof v.webSocketDebuggerUrl === "string" && v.webSocketDebuggerUrl.includes("/devtools/browser/") ? host : null;
        } catch {
          return null;
        }
      }),
    );
    const cdp = answers.filter((h): h is string => h !== null);
    if (cdp.length > 1) {
      this.log(`two CDP endpoints answer on port ${port} (127.0.0.1 and [::1]); not guessing which is the agent's`);
      return null;
    }
    return cdp[0] ?? null;
  }

  /** The page targets on a host:port, or null when nothing answers in time. */
  private async listTargets(host: string, port: number): Promise<CdpListTarget[] | null> {
    try {
      const rows = await fetchJson<CdpListTarget[]>(`http://${host}:${port}/json/list`, this.probeTimeoutMs);
      return Array.isArray(rows) ? rows.filter((t) => t.type === "page") : null;
    } catch {
      return null;
    }
  }

  private static publicTargets(rows: CdpListTarget[]): BrowserPreviewTarget[] {
    return rows.map((t) => ({ id: t.id, title: t.title, url: t.url }));
  }

  /** `GET /api/chats/:id/browser`. */
  async status(chatId: string): Promise<BrowserPreviewStatus> {
    const servers = await Promise.all(
      BROWSER_MCP_SERVERS.map(async (server): Promise<BrowserPreviewServerStatus | null> => {
        const ep = await this.endpoint(chatId, server);
        if (!ep) return null;
        if (ep.descriptor.remote) return { server, state: "remote", targets: [] };
        const host = await this.host(ep.descriptor);
        const rows = host ? await this.listTargets(host, ep.descriptor.port!) : null;
        return rows
          ? { server, state: "live", targets: BrowserPreviewService.publicTargets(rows) }
          : { server, state: "no-browser", targets: [] };
      }),
    );
    return { chatId, servers: servers.filter((s): s is BrowserPreviewServerStatus => s !== null) };
  }

  /* -------------------------------------------------------------- viewing */

  /**
   * Connect one viewer to one page. Resolves null (and sends nothing) when the
   * chat has no live browser for that server or no such page; the route turns
   * that into a 4404 close.
   */
  async attach(
    chatId: string,
    server: BrowserMcpServer,
    targetId: string,
    viewer: PreviewViewer,
  ): Promise<PreviewViewerHandle | null> {
    const key = `${chatId}\u0000${server}\u0000${targetId}`;
    let attachment = this.attachments.get(key) ?? null;
    if (!attachment) {
      let pending = this.connecting.get(key);
      if (!pending) {
        pending = this.connect(key, chatId, server, targetId).finally(() => this.connecting.delete(key));
        this.connecting.set(key, pending);
      }
      attachment = await pending;
    }
    if (!attachment) return null;

    const state: ViewerState = { viewer, control: false, seq: 0 };
    viewer.sendJson({ type: "ready", server, targetId, control: false });
    attachment.addViewer(state);
    const a = attachment;
    let detached = false;
    return {
      receive: (msg) => {
        if (detached) return;
        if (msg.type === "control") {
          state.control = msg.on;
          viewer.sendJson({ type: "control", on: msg.on });
          return;
        }
        // Input is a per-connection privilege the human turns on; off is the
        // default and the safe one for a socket somebody merely opened.
        if (!state.control) {
          viewer.sendJson({ type: "error", message: "input ignored: control is off for this viewer" });
          return;
        }
        void a.input(msg).catch((err: unknown) => {
          viewer.sendJson({ type: "error", message: `input failed: ${(err as Error).message}` });
        });
      },
      detach: () => {
        if (detached) return;
        detached = true;
        a.removeViewer(state);
      },
    };
  }

  private async connect(key: string, chatId: string, server: BrowserMcpServer, targetId: string): Promise<Attachment | null> {
    const ep = await this.endpoint(chatId, server);
    if (!ep || ep.descriptor.remote) return null;
    const port = ep.descriptor.port!;
    const host = await this.host(ep.descriptor);
    if (!host) return null;
    const rows = await this.listTargets(host, port);
    const target = rows?.find((t) => t.id === targetId);
    if (!target) return null;
    // Rebuilt rather than taken from the row: the socket must go to the
    // address `host()` attributed, whatever host Chrome reported.
    const url = `ws://${host}:${port}/devtools/page/${encodeURIComponent(target.id)}`;
    let cdp: CdpSocket;
    try {
      cdp = await CdpSocket.open(url, this.probeTimeoutMs * 3);
    } catch (err) {
      this.log(`could not attach to ${server} page for chat ${chatId}`, err);
      return null;
    }
    const attachment = new Attachment(key, chatId, server, targetId, cdp, (a) => this.onAttachmentEmpty(a), this.log);
    this.attachments.set(key, attachment);
    this.ensurePoller(chatId, server, host, port, rows!);
    await attachment.start(this.isMeasuring(chatId), MEASURING_REASON);
    return attachment;
  }

  private onAttachmentEmpty(a: Attachment): void {
    if (this.attachments.get(a.key) !== a) return;
    this.attachments.delete(a.key);
    void a.release();
    const serverKey = `${a.chatId}\u0000${a.server}`;
    const stillWatched = [...this.attachments.values()].some((x) => x.chatId === a.chatId && x.server === a.server);
    if (!stillWatched) {
      const p = this.pollers.get(serverKey);
      if (p) clearInterval(p.timer);
      this.pollers.delete(serverKey);
    }
  }

  /**
   * Re-read the page list while (and only while) someone watches this server,
   * so a new tab, a closed tab or a navigation reaches the viewer. HTTP, not
   * `Target.setDiscoverTargets`: discovery over CDP is outside the allowlist,
   * and this endpoint changes nothing in the browser.
   */
  private ensurePoller(chatId: string, server: BrowserMcpServer, host: string, port: number, initial: CdpListTarget[]): void {
    const serverKey = `${chatId}\u0000${server}`;
    if (this.pollers.has(serverKey)) return;
    const state = { timer: undefined as unknown as NodeJS.Timeout, last: JSON.stringify(BrowserPreviewService.publicTargets(initial)) };
    let busy = false;
    state.timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void this.listTargets(host, port)
        .then((rows) => {
          if (!this.pollers.has(serverKey)) return;
          // Nothing answering is the browser going away; each attachment's own
          // socket close says so, with the real reason.
          if (!rows) return;
          const targets = BrowserPreviewService.publicTargets(rows);
          const now = JSON.stringify(targets);
          if (now === state.last) return;
          state.last = now;
          const ids = new Set(targets.map((t) => t.id));
          for (const a of [...this.attachments.values()]) {
            if (a.chatId !== chatId || a.server !== server) continue;
            for (const v of a.viewers) v.viewer.sendJson({ type: "targets", targets });
            if (!ids.has(a.targetId)) a.shutdown("the page was closed");
          }
        })
        .finally(() => {
          busy = false;
        });
    }, this.targetPollMs);
    state.timer.unref?.();
    this.pollers.set(serverKey, state);
  }

  /* ------------------------------------------------- measurement pausing */

  private isMeasuring(chatId: string): boolean {
    return (this.measuring.get(chatId)?.size ?? 0) > 0;
  }

  private setMeasuring(chatId: string, mutate: (s: Set<string>) => void): void {
    const before = this.isMeasuring(chatId);
    const set = this.measuring.get(chatId) ?? new Set<string>();
    mutate(set);
    if (set.size) this.measuring.set(chatId, set);
    else this.measuring.delete(chatId);
    const after = this.isMeasuring(chatId);
    if (before === after) return;
    for (const a of this.attachments.values()) {
      if (a.chatId !== chatId) continue;
      void a.setPaused(after, MEASURING_REASON);
    }
  }

  /* -------------------------------------------------------------- presence */

  private onBusEvent(evt: WsServerEvent): void {
    try {
      if (evt.type === "chat-message") this.onMessage(evt.chatId, evt.message as unknown as Record<string, unknown>);
      else if (evt.type === "chat-status") {
        // `done`/`error`: the runtime itself ended, and its MCP shims (and any
        // open trace) with it. `idle`/`failed`: a TURN ended — normally, by a
        // stop, or by failing — while the runtime and its browser live on.
        if (evt.status === "done" || evt.status === "error") this.onSessionEnded(evt.chatId);
        else if (evt.status === "idle" || evt.status === "failed") this.onTurnEnded(evt.chatId);
      }
      else if (evt.type === "chat-deleted") {
        this.onSessionEnded(evt.chatId);
        for (const a of [...this.attachments.values()]) if (a.chatId === evt.chatId) a.shutdown("the chat was deleted");
      }
    } catch (err) {
      this.log("bus event handling failed", err);
    }
  }

  private onMessage(chatId: string, m: Record<string, unknown>): void {
    if (m.kind === "tool_use") {
      const server = typeof m.server === "string" ? m.server : undefined;
      if (!server || !isBrowserMcpServer(server)) return;
      const tool = toolOf(String(m.name ?? ""));
      const id = String(m.toolUseId ?? "");
      const input = (m.input ?? {}) as Record<string, unknown>;
      this.pendingCalls.set(id, { chatId, server, tool, input });
      if (server === "chrome-devtools" && MEASURING_TOOLS.has(tool)) this.setMeasuring(chatId, (s) => s.add(id));
      return;
    }
    if (m.kind !== "tool_result") return;
    const id = String(m.toolUseId ?? "");
    const call = this.pendingCalls.get(id);
    if (!call) return;
    this.pendingCalls.delete(id);
    if (call.server === "chrome-devtools") {
      const ok = m.ok !== false && m.isError !== true;
      if (call.tool === "performance_start_trace") {
        // `autoStop: false` leaves the trace recording after the call returns,
        // until `performance_stop_trace`; anything else finished with it.
        this.setMeasuring(chatId, (s) => {
          s.delete(id);
          if (ok && call.input.autoStop === false) s.add(OPEN_TRACE);
        });
      } else if (call.tool === "lighthouse_audit") {
        this.setMeasuring(chatId, (s) => s.delete(id));
      } else if (call.tool === "performance_stop_trace") {
        this.setMeasuring(chatId, (s) => s.delete(OPEN_TRACE));
      }
    }
    void this.notePresence(chatId, call.server);
  }

  /** A call on `server` came back: advertise it if its shim published a local port. */
  private async notePresence(chatId: string, server: BrowserMcpServer): Promise<void> {
    const have = this.present.get(chatId);
    if (have?.has(server)) return;
    const ep = await this.endpoint(chatId, server);
    if (!ep || ep.descriptor.remote) return;
    const set = this.present.get(chatId) ?? new Set<BrowserMcpServer>();
    if (set.has(server)) return;
    set.add(server);
    this.present.set(chatId, set);
    this.publishPresence(chatId);
  }

  /**
   * Nothing is in flight once a turn has ended. A call interrupted by a stop
   * never gets a `tool_result` (nothing synthesizes one), so without this a
   * stopped `lighthouse_audit` would hold every viewer paused until the
   * runtime ended. An `autoStop:false` trace is NOT a call — it is still
   * recording in the live browser — so `OPEN_TRACE` stays until
   * `performance_stop_trace` or the runtime ends.
   */
  private onTurnEnded(chatId: string): void {
    const dangling = new Set<string>();
    for (const [id, call] of this.pendingCalls) {
      if (call.chatId !== chatId) continue;
      this.pendingCalls.delete(id);
      dangling.add(id);
    }
    if (dangling.size && this.measuring.has(chatId)) {
      this.setMeasuring(chatId, (s) => {
        for (const id of dangling) s.delete(id);
      });
    }
  }

  private onSessionEnded(chatId: string): void {
    for (const [id, call] of this.pendingCalls) if (call.chatId === chatId) this.pendingCalls.delete(id);
    if (this.measuring.has(chatId)) this.setMeasuring(chatId, (s) => s.clear());
    if (this.present.delete(chatId)) this.publishPresence(chatId);
  }

  private publishPresence(chatId: string): void {
    const servers = BROWSER_MCP_SERVERS.filter((s) => this.present.get(chatId)?.has(s));
    this.opts.bus?.publish({ type: "chat-browser", chatId, servers });
  }

  /** The presence hint as the bus last said it. */
  presence(chatId: string): BrowserMcpServer[] {
    return BROWSER_MCP_SERVERS.filter((s) => this.present.get(chatId)?.has(s));
  }
}
