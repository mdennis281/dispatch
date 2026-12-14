/**
 * BROWSER LIVE PREVIEW — the wire contract between the Dispatch server and a
 * client that watches (and, when the human asks, drives) the headless browser
 * an agent is driving through the bundled `playwright` / `chrome-devtools` MCP
 * servers.
 *
 * HOW THE PIXELS GET OUT. Each bundled server keeps launching its OWN Chrome
 * over its OWN `--remote-debugging-pipe`, exactly as before — the agent loses
 * nothing. The lazy shim that fronts the server additionally opens a loopback
 * `--remote-debugging-port` when it spawns it and records that port in a
 * descriptor file in the chat's owner dir. The server's `BrowserPreviewService`
 * reads the descriptor, attaches a SECOND CDP client to the page only while a
 * viewer is connected, and relays a JPEG screencast plus input. The client
 * never talks to that port: the PWA is used remotely through Dispatch's auth,
 * and the port is loopback-only by design.
 *
 * THE SURFACE, three pieces:
 *
 *   1. Presence — `chat-browser` on the main `/ws` bus
 *      ({@link ChatBrowserEventSchema}, declared in `wire.ts`). Raised when a
 *      session's tool call on one of the two servers has come back and that
 *      server's shim has a preview descriptor; cleared when the session ends
 *      (chat status `done`/`error`) or the chat is deleted. It is a HINT for the
 *      chat header — driven by what the broker already observes, no polling —
 *      and deliberately cheap, so it can be stale in one direction: the agent
 *      may have closed its browser since. Confirm with (2) before showing a
 *      viewer. A client that connects late (reload, reconnect) asks (2) when it
 *      opens the chat; the event only carries changes.
 *
 *   2. Probe — `GET /api/chats/:id/browser` → {@link BrowserPreviewStatus}.
 *      Reads the descriptors and confirms each against its port with a short
 *      timeout. A server whose browser is up lists its page targets.
 *
 *   3. Stream — WebSocket
 *      `/api/chats/:id/browser/:server/:targetId/stream?ticket=<ws ticket>`
 *      (ticket from `POST /api/auth/ws-ticket`, same as `/ws`). One socket
 *      watches one page. Server → client: binary messages are frames
 *      ({@link encodeBrowserPreviewFrame} / {@link decodeBrowserPreviewFrame}),
 *      text messages are JSON {@link BrowserPreviewServerMessage}. Client →
 *      server: JSON {@link BrowserPreviewClientMessage}.
 *
 * CONTROL. Every socket starts as a pure viewer. Input is forwarded only after
 * that socket sends `{type:"control", on:true}` — a per-connection toggle any
 * viewer may flip at any time; the agent does not grant it. Input sent with
 * control off is DROPPED (and answered with an `error` so a buggy client finds
 * out). The server enforces a CDP method allowlist
 * ({@link BROWSER_PREVIEW_CDP_METHODS}); nothing a client sends can create a
 * target, focus a tab, or change emulation under the agent.
 *
 * COORDINATES. Mouse `x`/`y` are CSS pixels in the page's viewport — the same
 * space as the frame header's `deviceWidth`/`deviceHeight`. A client showing
 * the JPEG at some other size maps `x = clientX / shownWidth * deviceWidth`
 * (and likewise for y); it must NOT use the JPEG's own pixel size, which can
 * differ on a high-DPI page.
 */
import { z } from "zod";
import { BROWSER_MCP_SERVERS, type BrowserMcpConfig, type BrowserMcpServer } from "./project-config.js";

/* ---------------------------------------------------------------- engines */

/**
 * Engines that speak CDP and can therefore be previewed. Firefox and WebKit
 * under Playwright do not expose a CDP port, so a project on those simply has
 * no preview — the agent's browser is unaffected either way.
 */
export const BROWSER_PREVIEW_ENGINES = ["chrome", "chromium", "msedge"] as const;

/**
 * Whether one bundled server gets a preview port: the project has not opted
 * out (`preview: false`) and the browser that server drives speaks CDP.
 * `engine` only steers playwright — chrome-devtools always drives Chrome.
 */
export function browserPreviewEnabled(
  server: BrowserMcpServer,
  config: Pick<BrowserMcpConfig, "engine" | "preview">,
): boolean {
  if (config.preview === false) return false;
  if (server === "chrome-devtools") return true;
  return (BROWSER_PREVIEW_ENGINES as readonly string[]).includes(config.engine);
}

/* -------------------------------------------------------------- allowlist */

/**
 * The ONLY CDP methods the preview ever sends to the agent's browser.
 *
 * Everything here either reads pixels or injects input the agent's next tool
 * call will observe as if a human had done it. Deliberately absent:
 * `Target.createTarget`, `Page.bringToFront`, `Emulation.*`, `Page.enable` —
 * anything that would change what the agent's own session sees. Target
 * discovery uses the HTTP `/json/list` endpoint instead of `Target.*`.
 */
export const BROWSER_PREVIEW_CDP_METHODS = [
  "Page.startScreencast",
  "Page.stopScreencast",
  "Page.screencastFrameAck",
  "Page.captureScreenshot",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
] as const;
export type BrowserPreviewCdpMethod = (typeof BROWSER_PREVIEW_CDP_METHODS)[number];

/* ------------------------------------------------------------------ probe */

/** One page the agent's browser has open. */
export const BrowserPreviewTargetSchema = z.object({
  /** CDP target id; the `:targetId` segment of the stream URL. */
  id: z.string(),
  title: z.string(),
  url: z.string(),
});
export type BrowserPreviewTarget = z.infer<typeof BrowserPreviewTargetSchema>;

/**
 * Where one server's preview stands.
 *
 *   • `live`       — its browser is up and answering; `targets` lists pages.
 *   • `no-browser` — the server is running but has no browser open right now
 *                    (not launched yet, or the agent closed it). It reappears
 *                    on the same port when the agent opens one.
 *   • `remote`     — the server runs on another machine (MCP placement); its
 *                    browser is not reachable from here, so no preview.
 */
export const BrowserPreviewStateSchema = z.enum(["live", "no-browser", "remote"]);
export type BrowserPreviewState = z.infer<typeof BrowserPreviewStateSchema>;

export const BrowserPreviewServerStatusSchema = z.object({
  server: z.enum(BROWSER_MCP_SERVERS),
  state: BrowserPreviewStateSchema,
  /** Page targets. Empty unless `state` is `live`. */
  targets: z.array(BrowserPreviewTargetSchema),
});
export type BrowserPreviewServerStatus = z.infer<typeof BrowserPreviewServerStatusSchema>;

/**
 * `GET /api/chats/:id/browser`. A server with no descriptor at all (never
 * started this session, preview disabled, engine without CDP) is simply absent
 * from `servers`, so an empty list means "nothing to show".
 */
export const BrowserPreviewStatusSchema = z.object({
  chatId: z.string(),
  servers: z.array(BrowserPreviewServerStatusSchema),
});
export type BrowserPreviewStatus = z.infer<typeof BrowserPreviewStatusSchema>;

/* ----------------------------------------------------------------- stream */

/** Modifier bitmask, CDP's own: Alt=1, Ctrl=2, Meta=4, Shift=8. */
const Modifiers = z.number().int().min(0).max(15).optional();

export const BrowserPreviewMouseMessageSchema = z.object({
  type: z.literal("mouse"),
  event: z.enum(["move", "down", "up", "wheel"]),
  /** CSS px in the page viewport — see COORDINATES in the file docblock. */
  x: z.number(),
  y: z.number(),
  button: z.enum(["none", "left", "middle", "right", "back", "forward"]).optional(),
  /** Bitmask of pressed buttons: left=1, right=2, middle=4, back=8, forward=16. */
  buttons: z.number().int().min(0).max(31).optional(),
  clickCount: z.number().int().min(0).max(3).optional(),
  /** Wheel deltas in CSS px; only read for `wheel`. */
  deltaX: z.number().optional(),
  deltaY: z.number().optional(),
  modifiers: Modifiers,
});

export const BrowserPreviewKeyMessageSchema = z.object({
  type: z.literal("key"),
  event: z.enum(["down", "up"]),
  /** DOM `KeyboardEvent.key`, e.g. "a", "Enter", "ArrowLeft". */
  key: z.string().max(64),
  /** DOM `KeyboardEvent.code`, e.g. "KeyA". */
  code: z.string().max(64).optional(),
  /**
   * The character(s) a key-down types, when it types any. Omit for non-text
   * keys (arrows, Backspace, Tab) — sending `text` for those inserts a
   * literal. Enter is the exception: it carries `"\r"`, as Puppeteer's and
   * Playwright's keyboards send it, because without it Chrome raises no
   * keypress and a form never submits.
   */
  text: z.string().max(16).optional(),
  /** Legacy `keyCode`; needed for Enter/Backspace/Tab/arrows to act. */
  keyCode: z.number().int().min(0).max(255).optional(),
  modifiers: Modifiers,
});

/** Insert text as one composition (paste, IME). */
export const BrowserPreviewTextMessageSchema = z.object({
  type: z.literal("text"),
  text: z.string().max(10_000),
});

/** Turn this socket's control on or off. Off on connect. */
export const BrowserPreviewControlMessageSchema = z.object({
  type: z.literal("control"),
  on: z.boolean(),
});

export const BrowserPreviewClientMessageSchema = z.discriminatedUnion("type", [
  BrowserPreviewControlMessageSchema,
  BrowserPreviewMouseMessageSchema,
  BrowserPreviewKeyMessageSchema,
  BrowserPreviewTextMessageSchema,
]);
export type BrowserPreviewClientMessage = z.infer<typeof BrowserPreviewClientMessageSchema>;

/**
 * Server → client JSON messages.
 *
 *   • `ready`         — first message; the socket is attached. `control` is
 *                       always false here.
 *   • `control`       — echo of this socket's control state after a toggle.
 *   • `targets`       — the server's page list changed (new tab, closed tab,
 *                       navigation, retitle). Full list, not a delta.
 *   • `paused`/`resumed` — the screencast is held while the agent measures
 *                       something a viewer would skew (a chrome-devtools
 *                       performance trace or Lighthouse audit). Input still
 *                       works; frames stop until `resumed`.
 *   • `error`         — something this socket asked for was refused (input
 *                       with control off, a malformed message). Not fatal.
 *   • `closed`        — the page went away or the browser shut down; the
 *                       server closes the socket right after.
 */
export const BrowserPreviewServerMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ready"),
    server: z.enum(BROWSER_MCP_SERVERS),
    targetId: z.string(),
    control: z.boolean(),
  }),
  z.object({ type: z.literal("control"), on: z.boolean() }),
  z.object({ type: z.literal("targets"), targets: z.array(BrowserPreviewTargetSchema) }),
  z.object({ type: z.literal("paused"), reason: z.string() }),
  z.object({ type: z.literal("resumed") }),
  z.object({ type: z.literal("error"), message: z.string() }),
  z.object({ type: z.literal("closed"), reason: z.string() }),
]);
export type BrowserPreviewServerMessage = z.infer<typeof BrowserPreviewServerMessageSchema>;

/**
 * The JSON header packed in front of each frame's JPEG bytes. Mirrors CDP's
 * `Page.ScreencastFrameMetadata`, plus a per-socket sequence number.
 */
export interface BrowserPreviewFrameHeader {
  seq: number;
  /** Viewport size in CSS px — the space mouse coordinates are in. */
  deviceWidth: number;
  deviceHeight: number;
  pageScaleFactor: number;
  /** Top offset of the page area in CSS px (0 headless). */
  offsetTop: number;
  scrollOffsetX: number;
  scrollOffsetY: number;
  /** Chrome's capture time, seconds since epoch, when it gave one. */
  timestamp?: number;
}

/**
 * Binary frame layout: `[uint32 big-endian header length][UTF-8 JSON header][JPEG]`.
 *
 * Packed into ONE message rather than a JSON message followed by a binary one
 * so a frame and its metadata can never be paired wrongly, and no base64 —
 * a 1280×800 JPEG is tens of KB per frame, and a third more on every frame
 * would be paid by a phone on a mobile link.
 */
export function encodeBrowserPreviewFrame(header: BrowserPreviewFrameHeader, jpeg: Uint8Array): Uint8Array {
  const head = asciiBytes(JSON.stringify(header));
  const out = new Uint8Array(4 + head.length + jpeg.length);
  new DataView(out.buffer).setUint32(0, head.length, false);
  out.set(head, 4);
  out.set(jpeg, 4 + head.length);
  return out;
}

/**
 * The header is numbers and fixed ASCII keys, so byte-per-char is exact — and
 * keeps this file free of `TextEncoder`, which `shared`'s lib (no DOM, no Node
 * types) does not declare. A non-ASCII char would be a bug in the header.
 */
function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0x7f;
  return out;
}

/** Inverse of {@link encodeBrowserPreviewFrame}. Null on a malformed buffer. */
export function decodeBrowserPreviewFrame(
  data: ArrayBuffer | Uint8Array,
): { header: BrowserPreviewFrameHeader; jpeg: Uint8Array } | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length < 4) return null;
  const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
  if (4 + len > bytes.length) return null;
  try {
    let text = "";
    for (const b of bytes.subarray(4, 4 + len)) text += String.fromCharCode(b);
    const header = JSON.parse(text) as BrowserPreviewFrameHeader;
    return { header, jpeg: bytes.subarray(4 + len) };
  } catch {
    return null;
  }
}

/** WebSocket close codes the stream uses beyond the standard ones. */
export const BROWSER_PREVIEW_CLOSE = {
  /** No live browser / no such target for this chat. */
  notFound: 4404,
  /** The page closed or the browser went away mid-stream. */
  gone: 4410,
} as const;
