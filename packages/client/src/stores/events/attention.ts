/**
 * What asks for the human: cards, the Attention Queue with its OS notifications and
 * badge, and toasts.
 */
import type { AttentionItem } from "@dispatch/shared";
import {
  notifyAttention,
  syncChatNotification,
  setAttentionBadge,
} from "../../lib/browserNotify.js";
import { useChats } from "../chats.js";
import { useMessages } from "../messages.js";
import { useAttention } from "../attention.js";
import { useNotices } from "../notices.js";
import { useBrowserPreview } from "../browserPreview.js";
import { noteTakeoverCard } from "../liveSession.js";
import type { Handlers } from "./handlers.js";

/**
 * One chat's outstanding items, most-urgent-first (the store keeps `items`
 * sorted). Drives the "+N more" count on that chat's single OS notification.
 */
function itemsForChat(chatId: string): AttentionItem[] {
  return useAttention.getState().visible.filter((i) => i.chatId === chatId);
}

export const attentionEvents = {
  "permission-request": (evt) => {
    // Synthesize the inline pending permission card immediately (the server
    // only persists the `permission` row once it's resolved). The attention
    // item rides a separate `attention-add`. The later resolved row replaces
    // this one in place (deduped by requestId in messages.append).
    useMessages.getState().upsertPermissionRequest(evt.chatId, evt.request);
    noteTakeoverCard(evt.request);
  },

  "permission-resolved": (evt) => {
    useMessages.getState().resolvePermission(evt.chatId, evt.requestId, evt.decision);
    // Every way a card ends publishes this — an answer, a stopped turn, an
    // ended or errored session, a deleted chat — so the viewer's "the agent
    // is asking you" prominence cannot outlive its card. Keyed to the card,
    // so a stale resolution cannot clear a newer request.
    useBrowserPreview.getState().clearControlRequest(evt.chatId, evt.requestId);
  },

  "attention-add": (evt) => {
    useAttention.getState().add(evt.item);
    // …and, if you're not looking at the app, as an OS notification. Fired
    // here rather than from a component so it doesn't depend on which view
    // happens to be mounted. Never awaited: delivery is best-effort.
    const title = useChats.getState().byId[evt.item.chatId]?.title;
    const outstanding = itemsForChat(evt.item.chatId).length;
    // Nothing the queue filter hides may raise a toast: a kind muted out of
    // the inbox that still buzzed the OS would be the one alert you cannot
    // find the row for. (The per-device notification filter is separate and
    // stricter — `notifyAttention` applies it on top.)
    if (useAttention.getState().visible.some((i) => i.id === evt.item.id)) {
      void notifyAttention(evt.item, title, outstanding);
    }
    void setAttentionBadge(useAttention.getState().visible.length);
  },

  "attention-filter": (evt) => {
    // Another window (or another device) saved the app-wide queue filter.
    // Re-stamping the badge is the point as much as the list is: muting a kind
    // that already has rows must take them off the OS icon now, not whenever
    // the next attention event happens to arrive.
    useAttention.getState().setFilter(evt.filter);
    void setAttentionBadge(useAttention.getState().visible.length);
  },

  "attention-resolve": (evt) => {
    // The event's chatId is optional, so read the owner off the item we still
    // hold before dropping it — otherwise there is nothing left to re-render.
    const chatId =
      evt.chatId ?? useAttention.getState().items.find((i) => i.id === evt.id)?.chatId;
    useAttention.getState().resolve(evt.id);
    // Answered elsewhere (or by you, in-app) — withdraw the OS toast so the
    // notification centre doesn't hold decisions that are already made. If the
    // chat still has other items, the toast is corrected rather than removed.
    if (chatId) {
      const title = useChats.getState().byId[chatId]?.title;
      void syncChatNotification(chatId, itemsForChat(chatId), title);
    }
    void setAttentionBadge(useAttention.getState().visible.length);
  },

  notice: (evt) => {
    useNotices.getState().push({
      level: evt.level,
      text: evt.text,
      chatId: evt.chatId,
    });
  },

  error: (evt) => {
    useNotices.getState().push({
      level: "error",
      text: evt.message,
      detail: evt.detail,
      chatId: evt.chatId,
    });
  },
} satisfies Partial<Handlers>;
