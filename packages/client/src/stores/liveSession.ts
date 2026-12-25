/**
 * What only a chat's running session on the server knows, and no transcript row
 * holds: the cards it is waiting on and the guards lifted for it. Both are read
 * again on every connect, the guards on every opening of a chat, and the cards
 * whenever its transcript is fetched, so not for a chat that is still loaded.
 */
import type { PermissionRequest } from "@dispatch/shared";
import { api } from "../lib/api.js";
import { useChats } from "./chats.js";
import { useMessages } from "./messages.js";
import { useBrowserPreview } from "./browserPreview.js";
import { takeoverControlRequest } from "../lib/browserTakeover.js";

/**
 * Re-read one chat's live guard exemptions from the server.
 *
 * A REST read rather than something the WS snapshot carries, for the same reason
 * `context-usage` is one: this is live-session state with no persistent home, so
 * the only place it exists is the broker. Best-effort — a failed read leaves the
 * previous answer rather than falsely clearing the chip.
 */
export async function loadExemptions(chatId: string): Promise<void> {
  try {
    useChats.getState().setExemptions(chatId, await api.chats.exemptions(chatId));
  } catch {
    /* keep whatever we last knew */
  }
}

/**
 * A pending `request_browser_takeover` card raises the viewer's take-control
 * prominence for its chat (see `BrowserControlRequest`). It never opens the
 * pane or turns control on — that stays the human's move.
 */
export function noteTakeoverCard(request: PermissionRequest): void {
  const t = takeoverControlRequest(request);
  if (!t) return;
  useBrowserPreview.getState().requestControl(t.chatId, { reason: t.reason, server: t.server, requestId: t.requestId });
}

/**
 * Re-materialize the inline cards for permission/question requests that are
 * still open on the server, optionally narrowed to one chat.
 *
 * These cards are synthesized client-side from the transient `permission-request`
 * event and are only PERSISTED once resolved, so anything that (re)builds a
 * transcript from the REST snapshot drops them — a reconnect, and equally an
 * ordinary chat re-open after LRU eviction. Left un-restored, the chat sits at
 * "Awaiting input" with its tool card spinning and no card to answer, and the
 * blocked tool can never be released.
 *
 * `upsertPermissionRequest` is idempotent and `setForChat` carries these
 * (absent-from-snapshot) rows, so it's safe regardless of load ordering.
 * Best-effort: a failed snapshot just means no re-materialized cards.
 */
export async function restorePendingPermissions(chatId?: string): Promise<void> {
  try {
    const fetchStartedAt = Date.now();
    const reqs = await api.attention.pendingPermissions();
    for (const r of reqs) {
      if (chatId && r.chatId !== chatId) continue;
      useMessages.getState().upsertPermissionRequest(r.chatId, r);
      if (chatId) noteTakeoverCard(r);
    }
    // The unfiltered call is the full snapshot taken on every (re)connect: it
    // also DROPS a takeover request whose card resolved while this client was
    // away and so never heard the `permission-resolved`.
    if (!chatId) useBrowserPreview.getState().syncControlRequests(reqs, fetchStartedAt);
  } catch {
    /* best-effort */
  }
}
