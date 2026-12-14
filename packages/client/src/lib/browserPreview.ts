/**
 * The pure half of the browser live preview viewer: where a pointer on the
 * shown frame lands in the agent's page, what a DOM key event becomes on the
 * wire, and which page a viewer is looking at. Protocol:
 * `packages/shared/src/browser-preview.ts`.
 *
 * Kept free of React and of the socket so every mapping that decides where a
 * human's click lands in somebody else's browser is unit-tested.
 */
import type {
  BrowserMcpServer,
  BrowserPreviewClientMessage,
  BrowserPreviewFrameHeader,
  BrowserPreviewServerStatus,
  BrowserPreviewStatus,
  BrowserPreviewTarget,
} from "@dispatch/shared";

type KeyMessage = Extract<BrowserPreviewClientMessage, { type: "key" }>;
type MouseMessage = Extract<BrowserPreviewClientMessage, { type: "mouse" }>;

/* ----------------------------------------------------------------- layout */

/**
 * The largest box with the page's aspect that fits `box`, never past 1:1.
 *
 * Capped at the page's own CSS size on purpose: "resolution stays whatever the
 * agent set", and blowing a 1280px page up to fill a 2560px expanded pane only
 * makes its text soft without showing anything more.
 */
export function fitFrame(
  boxWidth: number,
  boxHeight: number,
  pageWidth: number,
  pageHeight: number,
): { width: number; height: number } {
  if (boxWidth <= 0 || boxHeight <= 0 || pageWidth <= 0 || pageHeight <= 0) return { width: 0, height: 0 };
  const scale = Math.min(boxWidth / pageWidth, boxHeight / pageHeight, 1);
  return { width: Math.floor(pageWidth * scale), height: Math.floor(pageHeight * scale) };
}

/**
 * The page's CSS size from a frame: the header's `deviceWidth`, and a height
 * taken from the JPEG's own aspect. The JPEG's PIXEL size is not the CSS size
 * on a high-DPI page, but its aspect is the page's — and on a page with a
 * non-zero `offsetTop` the image is taller than `deviceHeight`, which the
 * aspect accounts for and `deviceHeight` would not.
 */
export function pageSize(
  header: Pick<BrowserPreviewFrameHeader, "deviceWidth" | "deviceHeight">,
  image: { width: number; height: number } | null,
): { width: number; height: number } {
  const w = header.deviceWidth;
  if (!image || image.width <= 0 || image.height <= 0) return { width: w, height: header.deviceHeight };
  return { width: w, height: (w * image.height) / image.width };
}

/**
 * Where a point on the SHOWN frame lands in the page, in the page's CSS px —
 * the space `Input.dispatchMouseEvent` takes (see COORDINATES in the protocol
 * docblock). `px`/`py` are offsets from the frame element's top-left, and
 * `shownWidth` its rendered width; the scale is uniform because the frame is
 * drawn at the page's aspect. `offsetTop` is the strip above the page area
 * that only a mobile-emulated page has; a point on it is clamped to the page's
 * top edge rather than sent as a negative y.
 */
export function toPagePoint(
  px: number,
  py: number,
  shownWidth: number,
  header: Pick<BrowserPreviewFrameHeader, "deviceWidth" | "deviceHeight" | "offsetTop">,
): { x: number; y: number } | null {
  if (shownWidth <= 0 || header.deviceWidth <= 0) return null;
  const scale = header.deviceWidth / shownWidth;
  const x = clamp(px * scale, 0, header.deviceWidth - 1);
  const y = clamp(py * scale - (header.offsetTop || 0), 0, Math.max(0, header.deviceHeight - 1));
  // Two decimals: CDP takes fractional CSS px, and nothing finer is meaningful.
  return { x: round2(x), y: round2(y) };
}

const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);
const round2 = (n: number) => Math.round(n * 100) / 100;

/* ------------------------------------------------------------------ input */

interface ModifierState {
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/** CDP's modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8. */
export function modifiersOf(e: ModifierState): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

const BUTTONS = ["left", "middle", "right", "back", "forward"] as const;

/** DOM `PointerEvent.button` → CDP's button name. -1 (no button change) is "none". */
export function mouseButton(domButton: number): NonNullable<MouseMessage["button"]> {
  return BUTTONS[domButton] ?? "none";
}

/**
 * DOM `buttons` → CDP `buttons`. The two bitmasks happen to be the SAME
 * (left=1, right=2, middle=4, back=8, forward=16) — this exists so that fact
 * is written down once and clamped to what the schema accepts.
 */
export function mouseButtons(domButtons: number): number {
  return domButtons & 31;
}

/**
 * Counts presses into double and triple clicks the way a native mouse does,
 * because a viewer that sends every press as `clickCount: 1` can never select
 * a word in the agent's page. A press continues the run when it is the same
 * button, soon enough after the last, and close enough to it.
 */
export class ClickCounter {
  private last: { at: number; x: number; y: number; button: string; count: number } | null = null;
  constructor(
    private readonly intervalMs = 500,
    private readonly slopPx = 4,
  ) {}

  press(at: number, x: number, y: number, button: string): number {
    const l = this.last;
    const continues =
      l !== null &&
      l.button === button &&
      at - l.at <= this.intervalMs &&
      Math.abs(x - l.x) <= this.slopPx &&
      Math.abs(y - l.y) <= this.slopPx;
    // The wire caps clickCount at 3; a fourth quick press starts a new run,
    // which is what Chrome does natively (it cycles back to 1).
    const count = continues && l.count < 3 ? l.count + 1 : 1;
    this.last = { at, x, y, button, count };
    return count;
  }

  /** The count of the run in progress — what the matching release carries. */
  get current(): number {
    return this.last?.count ?? 1;
  }
}

/**
 * Wheel deltas in CSS px. `deltaMode` 1 (lines — Firefox with a mouse wheel)
 * and 2 (pages) are converted, because the page's own scroll handlers only
 * ever see pixels from CDP.
 */
export function wheelDeltaPx(
  e: { deltaX: number; deltaY: number; deltaMode: number },
  pageHeight: number,
): { deltaX: number; deltaY: number } {
  const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? Math.max(pageHeight, 1) : 1;
  return { deltaX: e.deltaX * unit, deltaY: e.deltaY * unit };
}

interface KeyLike extends ModifierState {
  key: string;
  code: string;
  keyCode?: number;
  isComposing?: boolean;
}

/**
 * Windows virtual-key codes for the keys whose action Chrome takes from the
 * keyCode rather than the key (Enter, Backspace, Tab, the arrows…). Used only
 * when the event did not carry one — a synthetic event, or a browser that
 * reports 0 — since the real `keyCode` is right for every key on every layout.
 */
const VK: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Shift: 16, Control: 17, Alt: 18, Pause: 19, CapsLock: 20,
  Escape: 27, " ": 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
  Meta: 91, ContextMenu: 93,
  F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, F9: 120, F10: 121, F11: 122, F12: 123,
};

/**
 * Keys that describe an input-method state rather than a key — sending them
 * would type the word "Process" or fire a keydown no page can make sense of.
 */
const NOT_KEYS = new Set(["Dead", "Process", "Unidentified", ""]);

/**
 * A DOM key event as a preview `key` message, or null for an event that must
 * not reach the page (IME composition, dead keys).
 *
 * `text` is what makes Chrome TYPE: the server sends a key with text as
 * `keyDown` (which inserts it) and one without as `rawKeyDown`. So a printable
 * character carries itself — unless Ctrl or ⌘ is held, which makes it a
 * shortcut (Ctrl+A selects, it does not type "a"). AltGr arrives as Ctrl+Alt on
 * Windows and DOES type (`@` on a German layout), so that pair is let through.
 * Enter carries `"\r"`, as Puppeteer's and Playwright's keyboards both send it:
 * without it Chrome never generates the keypress that submits a form or breaks
 * a line in a textarea.
 */
export function keyMessage(e: KeyLike, event: "down" | "up"): KeyMessage | null {
  if (e.isComposing || NOT_KEYS.has(e.key) || e.key.length > 64) return null;
  const modifiers = modifiersOf(e);
  const altGr = e.ctrlKey && e.altKey && !e.metaKey;
  const shortcut = (e.ctrlKey || e.metaKey) && !altGr;
  let text: string | undefined;
  if (event === "down") {
    if (e.key === "Enter") text = "\r";
    else if ([...e.key].length === 1 && !shortcut) text = e.key;
  }
  const keyCode = e.keyCode && e.keyCode !== 229 && e.keyCode <= 255 ? e.keyCode : VK[e.key] ?? letterCode(e.key);
  return {
    type: "key",
    event,
    key: e.key,
    ...(e.code ? { code: e.code.slice(0, 64) } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(keyCode !== undefined ? { keyCode } : {}),
    ...(modifiers ? { modifiers } : {}),
  };
}

/** VK_A..VK_Z and VK_0..VK_9 are their uppercase ASCII codes. */
function letterCode(key: string): number | undefined {
  if (key.length !== 1) return undefined;
  const c = key.toUpperCase().charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 48 && c <= 57) ? c : undefined;
}

/** Paste is sent as text, in chunks the wire accepts (10k chars per message). */
export function pasteMessages(text: string, chunk = 10_000): Extract<BrowserPreviewClientMessage, { type: "text" }>[] {
  const out: Extract<BrowserPreviewClientMessage, { type: "text" }>[] = [];
  for (let i = 0; i < text.length; i += chunk) out.push({ type: "text", text: text.slice(i, i + chunk) });
  return out;
}

/* -------------------------------------------------------------- selection */

/**
 * What the viewer should show, resolved from the last probe and what the
 * human (or the entry point) asked for.
 *
 *   • `unknown`  — not probed yet.
 *   • `absent`   — no server has a preview for this chat: the agent's session
 *                  ended (its shims exited and took their descriptors), or it
 *                  never opened a browser.
 *   • `no-browser` / `remote` — as the probe said, for the chosen server.
 *   • `no-page`  — the browser is up with no page open.
 *   • `live`     — `target` is the page to stream.
 */
export type BrowserSelection =
  | { kind: "unknown" }
  | { kind: "absent" }
  | { kind: "no-browser" | "remote"; server: BrowserMcpServer; servers: BrowserPreviewServerStatus[] }
  | { kind: "no-page"; server: BrowserMcpServer; servers: BrowserPreviewServerStatus[] }
  | {
      kind: "live";
      server: BrowserMcpServer;
      servers: BrowserPreviewServerStatus[];
      target: BrowserPreviewTarget;
      targets: BrowserPreviewTarget[];
    };

/**
 * Pick the server and page. A wanted server that is not live loses to one
 * that is — an entry point that named `playwright` should still show the
 * chrome-devtools browser rather than "no browser" when that is the one up —
 * except that an explicit pick of a non-live server reports that server's
 * state, so the picker never silently snaps back. A wanted page that has gone
 * falls to the first remaining one: the viewer follows the agent to its next
 * tab instead of dead-ending on "page closed".
 */
export function resolveSelection(
  status: BrowserPreviewStatus | undefined,
  wantServer: BrowserMcpServer | null,
  wantTarget: string | null,
  opts: { strictServer?: boolean } = {},
): BrowserSelection {
  if (!status) return { kind: "unknown" };
  const servers = status.servers;
  if (servers.length === 0) return { kind: "absent" };
  const wanted = wantServer ? servers.find((s) => s.server === wantServer) : undefined;
  const live = servers.find((s) => s.state === "live");
  const chosen =
    (opts.strictServer && wanted) ||
    (wanted?.state === "live" ? wanted : undefined) ||
    live ||
    wanted ||
    servers[0]!;
  if (chosen.state !== "live") return { kind: chosen.state, server: chosen.server, servers };
  const targets = chosen.targets;
  const target = targets.find((t) => t.id === wantTarget) ?? targets[0];
  if (!target) return { kind: "no-page", server: chosen.server, servers };
  return { kind: "live", server: chosen.server, servers, target, targets };
}

/** What the server picker and the header call each server. */
export const BROWSER_SERVER_LABEL: Record<BrowserMcpServer, string> = {
  playwright: "Playwright",
  "chrome-devtools": "Chrome DevTools",
};

/** A page's name for the picker: its title, else its address, else a placeholder. */
export function targetLabel(t: BrowserPreviewTarget): string {
  if (t.title.trim()) return t.title.trim();
  const a = pageAddress(t.url);
  return a.main + (a.rest ?? "") || "Untitled page";
}

/* ---------------------------------------------------------------- address */

/** How the toolbar shows a page's URL. */
export interface PageAddress {
  /** What identifies the page: the host, or a short name for a non-web page. */
  main: string;
  /** Path, query and fragment of an http(s) page — drawn dimmer, cut first. */
  rest?: string;
  /** The URL for the tooltip, capped: a `data:` URL can be a whole document. */
  full: string;
}

const FULL_ADDRESS_MAX = 300;

/**
 * A readable address for the toolbar. Agents write test pages as `data:`
 * URLs, and the raw `data:text/html;charset=utf-8,<title>…` ran the toolbar's
 * full width and pushed the control button onto a second row — so a non-web
 * page gets a short name and the tooltip carries the rest.
 */
export function pageAddress(url: string): PageAddress {
  const full = url.length > FULL_ADDRESS_MAX ? `${url.slice(0, FULL_ADDRESS_MAX)}…` : url;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();
  if (scheme === "http" || scheme === "https") {
    try {
      const u = new URL(url);
      const rest = u.pathname + u.search + u.hash;
      return { main: u.host, ...(rest && rest !== "/" ? { rest: safeDecode(rest) } : {}), full };
    } catch {
      return { main: url, full };
    }
  }
  if (scheme === "data") {
    const end = url.search(/[;,]/);
    const mime = url.slice(5, end < 0 ? undefined : end).trim().toLowerCase();
    const main =
      mime === "text/html" || mime === "application/xhtml+xml"
        ? "Inline page"
        : mime.startsWith("image/")
          ? "Inline image"
          : "Inline data";
    return { main, full };
  }
  if (scheme === "blob") {
    let origin = "";
    try {
      origin = new URL(url.slice(5)).host;
    } catch {
      /* an opaque blob: no origin to name */
    }
    return { main: origin ? `Generated page · ${origin}` : "Generated page", full };
  }
  if (scheme === "about") return { main: url === "about:blank" ? "Blank page" : url, full };
  if (scheme === "file") {
    const name = safeDecode(url.split(/[?#]/)[0]!.split("/").pop() ?? "");
    return { main: name || url, full };
  }
  return { main: url, full };
}

function safeDecode(s: string): string {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
}

/* ------------------------------------------------------------ the strip */

/**
 * The one strip a viewer may show between its toolbar and the page.
 *
 * - `request`: the agent called `request_browser_takeover` and is waiting on
 *   the human. Its turn is parked in that call, so there is no "the agent may
 *   be acting too" to say.
 * - `both-driving`: the human has control AND the chat is mid-turn with no
 *   request pending — the one case where both really are driving.
 * - `none`: everything else. Control on is carried by the button and the
 *   frame's outline, not by a banner.
 */
export type ViewerStrip =
  | { kind: "none" }
  | { kind: "request"; reason: string; requestId?: string }
  | { kind: "both-driving" };

export function viewerStrip(opts: {
  controlOn: boolean;
  request?: { reason: string; requestId?: string } | undefined;
  /** The chat's status; only `running` and `waiting` (mid-tool) are an agent acting. */
  chatStatus?: string | undefined;
}): ViewerStrip {
  if (opts.request) {
    return { kind: "request", reason: opts.request.reason, ...(opts.request.requestId ? { requestId: opts.request.requestId } : {}) };
  }
  if (opts.controlOn && (opts.chatStatus === "running" || opts.chatStatus === "waiting")) return { kind: "both-driving" };
  return { kind: "none" };
}

/* --------------------------------------------------------------- pop-out */

export interface BrowserWindowTarget {
  chatId: string;
  server: BrowserMcpServer;
}

const SERVERS: readonly string[] = ["playwright", "chrome-devtools"];

/** `?browser=<chatId>/<server>` — what `main.tsx` mounts the pop-out viewer for. */
export function browserWindowUrl(target: BrowserWindowTarget, origin: string): string {
  return `${origin}/?browser=${encodeURIComponent(target.chatId)}/${encodeURIComponent(target.server)}`;
}

export function parseBrowserWindowParams(search: string): BrowserWindowTarget | null {
  // Split the RAW value, then decode each half — see parseArtifactWindowParams.
  const raw = /(?:^\?|&)browser=([^&]*)/.exec(search)?.[1];
  if (!raw) return null;
  const slash = raw.lastIndexOf("/");
  if (slash <= 0 || slash === raw.length - 1) return null;
  try {
    const chatId = decodeURIComponent(raw.slice(0, slash));
    const server = decodeURIComponent(raw.slice(slash + 1));
    return SERVERS.includes(server) ? { chatId, server: server as BrowserMcpServer } : null;
  } catch {
    return null;
  }
}

/**
 * One window per chat and server: a second "Open in window" focuses the one
 * already showing that browser instead of stacking another beside it.
 */
export function browserWindowName(target: BrowserWindowTarget): string {
  return `dp-browser-${target.chatId}-${target.server}`.replace(/[^A-Za-z0-9_-]/g, "_");
}
