/**
 * The browser live preview, client side: which chats have a browser the human
 * could watch, whether the pane is open and on what, and whether the agent is
 * asking the human to take over. Protocol: `shared/src/browser-preview.ts`.
 *
 * Two inputs, and the difference matters:
 *
 *   • `presence` — the `chat-browser` bus event. A HINT, raised when a browser
 *     tool call comes back, cleared when the session ends. It only carries
 *     changes, and it does not notice the agent closing its browser.
 *   • `status`   — the probe (`GET /api/chats/:id/browser`), which reads the
 *     descriptors and confirms each against its port. Everything that SHOWS
 *     anything (the header badge, "Watch live" on a tool row, the viewer's
 *     state) reads this.
 *
 * Nothing here polls. A chat on screen probes when it opens, when the socket
 * reconnects, when presence changes and when a turn ends (`useBrowserProbe`);
 * a viewer re-probes when its stream closes. No frame is fetched until a viewer
 * is mounted and visible.
 *
 * Opening the browser pane closes the artifact pane and vice versa: both
 * occupy the same slot beside the transcript. Only this module knows about
 * both, so the artifact store stays unaware of it.
 */
import { create } from "zustand";
import type {
  BrowserMcpServer,
  BrowserPreviewStatus,
  BrowserPreviewTarget,
  PermissionRequest,
} from "@dispatch/shared";
import { api } from "../lib/api.js";
import { takeoverControlRequest } from "../lib/browserTakeover.js";
import { useArtifactView } from "./artifacts.js";

export interface OpenBrowserPreview {
  chatId: string;
  /** The server the entry point asked for; null lets the viewer pick a live one. */
  server: BrowserMcpServer | null;
  /**
   * A page the human picked; null follows the first page the server lists —
   * Chrome lists the newest tab first, so an unpinned viewer follows the
   * agent into a tab it just opened.
   */
  targetId: string | null;
  /**
   * The human picked `server` in the viewer, so show it even when it is not
   * live. An entry point's server is only a preference: a header badge or a
   * tool row naming playwright should still land on chrome-devtools' browser
   * when that is the one up, rather than on "no browser".
   */
  strict: boolean;
}

/**
 * THE HOOK FOR THE AGENT'S "PLEASE TAKE OVER" REQUEST (handoff tool, PR 3).
 *
 * Set one with `requestControl(chatId, { reason, server? })` and every viewer
 * of that chat makes its Take-control toggle prominent and shows `reason`,
 * and the header badge reads as a request rather than a status. It does not
 * open the pane, turn control on, or clear itself — the caller owns its
 * lifetime (`clearControlRequest` when the request is answered or withdrawn).
 * Control itself stays available with or without one: the request only makes
 * it louder.
 */
export interface BrowserControlRequest {
  /** The agent's words: why it wants a human at the wheel. */
  reason: string;
  /** The browser it means, when it said; viewers on another server still show it. */
  server?: BrowserMcpServer;
  /** Epoch ms, so a stale request can be told from a fresh one. */
  requestedAt: number;
  /**
   * The `request_browser_takeover` card behind it, when it came from one. The
   * viewer's strip answers that card, and `permission-resolved` clears the
   * request only if it names this id, so an old card resolving late cannot
   * clear a newer one.
   */
  requestId?: string;
}

interface BrowserPreviewStore {
  /** chatId → servers the bus last said have a previewable browser. */
  presence: Record<string, BrowserMcpServer[]>;
  /** chatId → the last probe. Absent = never probed. */
  status: Record<string, BrowserPreviewStatus>;
  open: OpenBrowserPreview | null;
  /** Fills the main area instead of sharing it with the transcript. */
  expanded: boolean;
  /** chatId → the agent is asking the human to take control. See {@link BrowserControlRequest}. */
  controlRequests: Record<string, BrowserControlRequest>;

  notePresence: (chatId: string, servers: BrowserMcpServer[]) => void;
  setStatus: (chatId: string, status: BrowserPreviewStatus) => void;
  /** A stream's `targets` message: the page list of one live server changed. */
  setTargets: (chatId: string, server: BrowserMcpServer, targets: BrowserPreviewTarget[]) => void;
  /** Ask the server now. Concurrent calls for one chat share a request. */
  probe: (chatId: string) => Promise<BrowserPreviewStatus | null>;
  openPreview: (chatId: string, server?: BrowserMcpServer | null, targetId?: string | null) => void;
  /** Move the open pane to another server/page (the pickers). */
  pick: (server: BrowserMcpServer, targetId: string | null) => void;
  close: () => void;
  setExpanded: (expanded: boolean) => void;
  requestControl: (
    chatId: string,
    request: { reason: string; server?: BrowserMcpServer; requestId?: string },
  ) => void;
  /** With `requestId`, only clears the request that card raised. */
  clearControlRequest: (chatId: string, requestId?: string) => void;
  /**
   * Make the card-backed requests match the server's full list of pending
   * cards (`GET /api/attention/permissions`): raise one for every open takeover
   * card, drop every card-backed one whose card is gone. How a client that
   * reconnects or reloads mid-request shows it — and how one that missed the
   * `permission-resolved` while offline stops showing it.
   *
   * `fetchStartedAt`: when the snapshot was requested. A request raised
   * after that (a live `permission-request` that overtook the response) is
   * newer than the snapshot, so its absence from it means nothing and it is
   * kept. Without this, a card raised right after a reconnect lost its badge
   * and strip to the older snapshot while the card itself stayed open.
   */
  syncControlRequests: (pending: readonly PermissionRequest[], fetchStartedAt?: number) => void;
  /** Drop everything known about a chat (it was deleted). */
  forget: (chatId: string) => void;
}

const inFlight = new Map<string, Promise<BrowserPreviewStatus | null>>();

const without = <T,>(rec: Record<string, T>, key: string): Record<string, T> => {
  if (!(key in rec)) return rec;
  const { [key]: _gone, ...rest } = rec;
  return rest;
};

// `undefined` (never heard) is NOT the same as `[]`: a client that loaded
// mid-session knows the browser only from its probe, and the session-end `[]`
// it then receives is the one event that must not be dropped as a no-op.
const sameServers = (a: readonly string[] | undefined, b: readonly string[]) =>
  a !== undefined && a.length === b.length && b.every((s, i) => a[i] === s);

export const useBrowserPreview = create<BrowserPreviewStore>((set, get) => ({
  presence: {},
  status: {},
  open: null,
  expanded: false,
  controlRequests: {},

  notePresence: (chatId, servers) => {
    if (sameServers(get().presence[chatId], servers)) return;
    set((s) => ({
      presence: { ...s.presence, [chatId]: servers },
      // Empty means the session ended and its shims took their browsers with
      // them — answer that at once rather than leave a "Live" badge up until
      // somebody probes. A non-empty change is confirmed by `useBrowserProbe`.
      ...(servers.length === 0 && s.status[chatId]
        ? { status: { ...s.status, [chatId]: { chatId, servers: [] } } }
        : {}),
    }));
  },

  setStatus: (chatId, status) => set((s) => ({ status: { ...s.status, [chatId]: status } })),

  setTargets: (chatId, server, targets) => {
    const current = get().status[chatId];
    if (!current) return;
    set((s) => ({
      status: {
        ...s.status,
        [chatId]: {
          ...current,
          servers: current.servers.map((row) =>
            row.server === server ? { ...row, state: "live" as const, targets } : row,
          ),
        },
      },
    }));
  },

  probe: (chatId) => {
    const pending = inFlight.get(chatId);
    if (pending) return pending;
    const p = api.chats
      .browser(chatId)
      .then((status) => {
        get().setStatus(chatId, status);
        return status;
      })
      // A failed probe leaves the last answer standing: a blip in the network
      // must not flicker the badge off and on.
      .catch(() => null)
      .finally(() => inFlight.delete(chatId));
    inFlight.set(chatId, p);
    return p;
  },

  openPreview: (chatId, server = null, targetId = null) => {
    useArtifactView.getState().close();
    set({ open: { chatId, server, targetId, strict: false } });
  },

  pick: (server, targetId) => {
    const open = get().open;
    if (open) set({ open: { ...open, server, targetId, strict: true } });
  },

  close: () => set({ open: null, expanded: false }),
  setExpanded: (expanded) => set({ expanded }),

  requestControl: (chatId, { reason, server, requestId }) =>
    set((s) => ({
      controlRequests: {
        ...s.controlRequests,
        [chatId]: {
          reason,
          ...(server ? { server } : {}),
          ...(requestId ? { requestId } : {}),
          requestedAt: Date.now(),
        },
      },
    })),

  clearControlRequest: (chatId, requestId) =>
    set((s) => {
      const current = s.controlRequests[chatId];
      if (!current || (requestId !== undefined && current.requestId !== requestId)) return s;
      return { controlRequests: without(s.controlRequests, chatId) };
    }),

  syncControlRequests: (pending, fetchStartedAt = Number.POSITIVE_INFINITY) =>
    set((s) => {
      const open = new Map<string, BrowserControlRequest>();
      for (const req of pending) {
        const t = takeoverControlRequest(req);
        if (!t) continue;
        // Keep the original timestamp across a reconnect: it is the same request.
        const same = s.controlRequests[t.chatId]?.requestId === t.requestId;
        open.set(t.chatId, {
          reason: t.reason,
          server: t.server,
          requestId: t.requestId,
          requestedAt: same ? s.controlRequests[t.chatId]!.requestedAt : (req.createdAt ?? Date.now()),
        });
      }
      const next: Record<string, BrowserControlRequest> = {};
      for (const [chatId, req] of Object.entries(s.controlRequests)) {
        // One nobody's card raised is its caller's to clear, not this sync's.
        if (!req.requestId || req.requestedAt >= fetchStartedAt) next[chatId] = req;
      }
      for (const [chatId, req] of open) next[chatId] = req;
      return { controlRequests: next };
    }),

  forget: (chatId) =>
    set((s) => ({
      presence: without(s.presence, chatId),
      status: without(s.status, chatId),
      controlRequests: without(s.controlRequests, chatId),
      ...(s.open?.chatId === chatId ? { open: null, expanded: false } : {}),
    })),
}));

// The other half of "one pane in the slot": an artifact opening closes this.
useArtifactView.subscribe((s, prev) => {
  if (s.open && s.open !== prev.open && useBrowserPreview.getState().open) {
    useBrowserPreview.getState().close();
  }
});

/** Whether `server` (or, without one, any server) has a browser up in this chat. */
export function useBrowserLive(chatId: string, server?: BrowserMcpServer): boolean {
  return useBrowserPreview(
    (s) => s.status[chatId]?.servers.some((r) => r.state === "live" && (!server || r.server === server)) ?? false,
  );
}
