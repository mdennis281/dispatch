/** A chat: its rows, its status, its record, and what it made. */
import { closeChatNotification, setAttentionBadge } from "../../lib/browserNotify.js";
import { useChats, statusIsActivity } from "../chats.js";
import { useMessages } from "../messages.js";
import { useAttention } from "../attention.js";
import { useCheckpoints } from "../checkpoints.js";
import { usePendingSends } from "../pendingSends.js";
import { useWakes } from "../wakes.js";
import { useArtifactView } from "../artifacts.js";
import { useBrowserPreview } from "../browserPreview.js";
import { preloadOnArtifactUpdated } from "../../lib/artifactPreload.js";
import { scheduleTurnEndRefresh } from "../projectLoads.js";
import type { Handlers } from "./handlers.js";

export const chatEvents = {
  "chat-message": (evt) => {
    // Same tick as the append, so React commits the ghost's removal and the
    // real row together — never both on screen, never neither.
    if (evt.message.kind === "user" && evt.message.clientId) {
      usePendingSends.getState().settle(evt.chatId, evt.message.clientId);
    }
    useMessages.getState().append(evt.chatId, evt.message);
    // A chat streaming in the BACKGROUND has no viewport to disturb, so its
    // window can be capped right here — otherwise every chat that ran this
    // session keeps every row it ever emitted, and `evictExcept` (chat switch
    // only) may not run for hours. The ACTIVE chat is trimmed by ChatView
    // instead, which knows whether the reader is pinned to the bottom.
    if (evt.chatId !== useChats.getState().activeChatId) {
      useMessages.getState().trimWindow(evt.chatId);
    }
    useChats.getState().bumpActivity(evt.chatId, evt.message.ts);
  },

  "message-chunk": (evt) => {
    useMessages.getState().chunk(evt.chatId, evt.messageId, evt.delta, evt.channel);
    useChats.getState().bumpActivity(evt.chatId);
  },

  "chat-status": (evt) => {
    useChats
      .getState()
      .setStatus(evt.chatId, evt.status, evt.activity, {
        queued: evt.queued,
        pending: evt.pending,
        prSettled: evt.prSettled,
      });
    // Not every status is the chat doing something — `broker.stop()` settles a
    // session to `done`/`idle` on behalf of the Power button and the idle
    // sweep, and bumping on those reset the row's age to "now" for something
    // the human did TO the chat rather than in it. See `statusIsActivity`.
    if (statusIsActivity(evt.status)) useChats.getState().bumpActivity(evt.chatId);
    // Only a `running` turn has an in-flight assistant stream. Any other state
    // — blocked on input, queued, or finished (idle/done/error) — means no live
    // stream, so clear lingering streaming buffers: a partial/aborted message's
    // text can't strand a stuck StreamingRow (perpetual ●●●) under a finished
    // section, whether the turn blocked on a prompt or ended outright.
    if (evt.status !== "running") {
      useMessages.getState().clearStreaming(evt.chatId);
    }
    // True turn-end (not merely blocked on input): the agent likely just touched
    // the repo (edits, commits, a PR). Re-pull the active project's worktrees /
    // diffs / PRs so those panels reflect reality without a manual page refresh.
    if (evt.status === "idle" || evt.status === "done" || evt.status === "error") {
      scheduleTurnEndRefresh(evt.chatId);
    }
  },

  "chat-context": (evt) => {
    useMessages.getState().setContext(evt.chatId, evt.contextTokens, evt.contextWindow);
  },

  "chat-exemptions": (evt) => {
    useChats.getState().setExemptions(evt.chatId, evt.exemptions);
  },

  "chat-wakes": (evt) => {
    useWakes.getState().set(evt.chatId, evt.wakes);
  },

  // The browser live-preview presence hint (shared/browser-preview.ts). A
  // hint only: the chat on screen re-probes when it changes (useBrowserProbe).
  "chat-browser": (evt) => {
    useBrowserPreview.getState().notePresence(evt.chatId, evt.servers);
  },

  "chat-update": (evt) => {
    useChats.getState().upsertChat(evt.chat);
  },

  "chat-deleted": (evt) => {
    // Authoritative deletion: drop the chat everywhere (sidebar reselects a
    // sibling) + clear any stray attention items. Idempotent, so it's a safe
    // backstop for the initiating tab and the real signal for every other tab.
    void closeChatNotification(evt.chatId);
    useAttention.getState().clearChat(evt.chatId);
    useChats.getState().removeChat(evt.chatId);
    useBrowserPreview.getState().forget(evt.chatId);
    useWakes.getState().set(evt.chatId, []);
    void setAttentionBadge(useAttention.getState().visible.length);
  },

  checkpoint: (evt) => {
    // Rollback anchor — record it so the chat can offer "Roll back here" only
    // where a restore point exists.
    useCheckpoints.getState().add(evt.chatId, evt.messageId);
  },

  "send-ack": (evt) => {
    if (evt.error) usePendingSends.getState().fail(evt.chatId, evt.clientId, evt.error);
    else usePendingSends.getState().settle(evt.chatId, evt.clientId);
  },

  "artifact-updated": (evt) => {
    // A pane following "latest" moves on this even when the transcript card
    // that used to be its only signal never rendered (scrolled away, a
    // collapsed tool group, another chat entirely).
    useArtifactView.getState().noteLatest(evt.chatId, evt.artifactId, evt.version);
    preloadOnArtifactUpdated(evt);
  },
} satisfies Partial<Handlers>;
