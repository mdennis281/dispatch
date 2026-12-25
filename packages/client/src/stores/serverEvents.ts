/**
 * What the app does for each event the server sends: one switch from a parsed
 * `WsServerEvent` to the store it changes. `lib/ws.ts` calls it for every frame.
 */
import type { WsServerEvent, AttentionItem } from "@dispatch/shared";
import { api } from "../lib/api.js";
import { publishServerEvent } from "../lib/eventTap.js";
import { refreshHarnesses } from "../lib/providerAvailability.js";
import { planStaleReload, runStaleReload } from "../lib/staleReload.js";
import {
  notifyAttention,
  syncChatNotification,
  closeChatNotification,
  setAttentionBadge,
} from "../lib/browserNotify.js";
import { useConnection } from "./connection.js";
import { useProjects } from "./projects.js";
import { useChats, statusIsActivity } from "./chats.js";
import { useMessages } from "./messages.js";
import { useAttention } from "./attention.js";
import { useRunners } from "./runners.js";
import { useTerminals } from "./terminals.js";
import { usePanels } from "./panels.js";
import { usePrs } from "./prs.js";
import { useMemory } from "./memory.js";
import { useConfig } from "./config.js";
import { useCheckpoints } from "./checkpoints.js";
import { useNotices } from "./notices.js";
import { useUsage } from "./usage.js";
import { useSubscriptions } from "./subscriptions.js";
import { useSshKeys } from "./sshKeys.js";
import { useUpdate } from "./update.js";
import { useRestartResume } from "./restartResume.js";
import { useScheduler } from "./scheduler.js";
import { usePendingSends } from "./pendingSends.js";
import { useArtifactView } from "./artifacts.js";
import { useBrowserPreview } from "./browserPreview.js";
import { preloadOnArtifactUpdated } from "../lib/artifactPreload.js";
import { hydrateUntilLanded } from "./hydrate.js";
import { noteTakeoverCard } from "./liveSession.js";
import { scheduleTurnEndRefresh } from "./projectLoads.js";

/**
 * One chat's outstanding items, most-urgent-first (the store keeps `items`
 * sorted). Drives the "+N more" count on that chat's single OS notification.
 */
function itemsForChat(chatId: string): AttentionItem[] {
  return useAttention.getState().visible.filter((i) => i.chatId === chatId);
}

/**
 * The one reducer: apply a server event to the stores, then hand the frame to
 * the event tap (lib/eventTap) for plugin code. The tap runs AFTER the switch
 * so a listener reads the stores as they are once the event has landed.
 */
export function applyServerEvent(evt: WsServerEvent): void {
  reduceServerEvent(evt);
  publishServerEvent(evt);
}

/**
 * Exhaustive over WsServerEvent so a new event type is a compile error until
 * it's handled.
 */
function reduceServerEvent(evt: WsServerEvent): void {
  switch (evt.type) {
    case "hello":
      useConnection.getState().onHello(evt.serverTime, evt.version);
      // A tab that didn't launch the upgrade has nobody to reload it, and a
      // stale bundle never recovers on its own. An in-flight update is left to
      // UpdatingScreen, which owns that reload and its loop guard.
      if (!useUpdate.getState().flight) {
        const plan = planStaleReload(
          typeof __BUILD_VERSION__ === "string" ? __BUILD_VERSION__ : "dev",
          evt.version,
          typeof sessionStorage === "undefined" ? undefined : sessionStorage,
        );
        if (plan !== "none") {
          void runStaleReload(plan);
          return;
        }
      }
      // (Re)hydrate the authoritative REST snapshot on every connect — the very
      // first one primes the app; a reconnect resyncs after a server restart.
      void hydrateUntilLanded();
      return;

    case "chat-message":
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
      return;

    case "message-chunk":
      useMessages.getState().chunk(evt.chatId, evt.messageId, evt.delta, evt.channel);
      useChats.getState().bumpActivity(evt.chatId);
      return;

    case "chat-status":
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
      return;

    case "chat-context":
      useMessages.getState().setContext(evt.chatId, evt.contextTokens, evt.contextWindow);
      return;

    case "chat-exemptions":
      useChats.getState().setExemptions(evt.chatId, evt.exemptions);
      return;

    case "permission-request":
      // Synthesize the inline pending permission card immediately (the server
      // only persists the `permission` row once it's resolved). The attention
      // item rides a separate `attention-add`. The later resolved row replaces
      // this one in place (deduped by requestId in messages.append).
      useMessages.getState().upsertPermissionRequest(evt.chatId, evt.request);
      noteTakeoverCard(evt.request);
      return;

    case "permission-resolved":
      useMessages.getState().resolvePermission(evt.chatId, evt.requestId, evt.decision);
      // Every way a card ends publishes this — an answer, a stopped turn, an
      // ended or errored session, a deleted chat — so the viewer's "the agent
      // is asking you" prominence cannot outlive its card. Keyed to the card,
      // so a stale resolution cannot clear a newer request.
      useBrowserPreview.getState().clearControlRequest(evt.chatId, evt.requestId);
      return;

    case "server-shutdown":
      // Deliberate stop, not a dropped link. Recording it is what tells the WS
      // client to stop reconnecting and the shell to show the stopped screen.
      useConnection.getState().onServerShutdown(evt.reason, evt.restarting);
      return;

    case "attention-add": {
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
      return;
    }

    case "attention-filter":
      // Another window (or another device) saved the app-wide queue filter.
      // Re-stamping the badge is the point as much as the list is: muting a kind
      // that already has rows must take them off the OS icon now, not whenever
      // the next attention event happens to arrive.
      useAttention.getState().setFilter(evt.filter);
      void setAttentionBadge(useAttention.getState().visible.length);
      return;

    case "attention-resolve": {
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
      return;
    }

    case "runner-log":
      useRunners.getState().appendLog(evt.runnerId, {
        stream: evt.stream,
        line: evt.line,
        ts: evt.ts,
      });
      return;

    case "runner-update":
      useRunners.getState().upsert(evt.runner);
      return;

    case "pr-update":
      usePanels.getState().upsertPr(evt.pr);
      return;

    // The catalog's live feed. Distinct from `pr-update` above, which is a
    // chat-scoped one-shot keyed by PR NUMBER — numbers collide across repos,
    // which is why the project-wide roster could never fold that one in.
    case "pr-record-update":
      usePrs.getState().upsert(evt.record);
      return;

    case "workflow-update":
      usePanels.getState().upsertRun(evt.run);
      return;

    case "worktree-update":
      usePanels.getState().upsertWorktree(evt.worktree);
      return;

    case "terminal-update":
      useTerminals.getState().upsert(evt.terminal);
      return;

    case "terminal-output":
      useTerminals.getState().appendLine(evt.terminalId, {
        stream: evt.stream,
        chunk: evt.chunk,
        ts: evt.ts,
      });
      return;

    case "terminal-closed":
      useTerminals.getState().close(evt.terminalId);
      return;

    case "terminal-backends":
      useTerminals.getState().setBackends(evt.backends, evt.ports);
      return;

    // A provider plugin was enabled or disabled. Re-read the list: a chat's
    // "provider unavailable" state is derived from it, so this is what lets a
    // chat on a re-enabled plugin recover without a reload (#426).
    case "ssh-keys-changed":
      if (useSshKeys.getState().loaded) void useSshKeys.getState().load();
      return;

    case "providers-changed":
      void refreshHarnesses();
      // Each account's login rides on the account list, and a login flip is
      // one of the things this event announces (#428).
      if (useSubscriptions.getState().loaded) void useSubscriptions.getState().load();
      return;

    case "checkpoint":
      // Rollback anchor — record it so the chat can offer "Roll back here" only
      // where a restore point exists.
      useCheckpoints.getState().add(evt.chatId, evt.messageId);
      return;

    case "chat-update":
      useChats.getState().upsertChat(evt.chat);
      return;

    case "chat-deleted":
      // Authoritative deletion: drop the chat everywhere (sidebar reselects a
      // sibling) + clear any stray attention items. Idempotent, so it's a safe
      // backstop for the initiating tab and the real signal for every other tab.
      void closeChatNotification(evt.chatId);
      useAttention.getState().clearChat(evt.chatId);
      useChats.getState().removeChat(evt.chatId);
      useBrowserPreview.getState().forget(evt.chatId);
      void setAttentionBadge(useAttention.getState().visible.length);
      return;

    case "project-update":
      useProjects.getState().upsertProject(evt.project);
      return;

    case "project-config-update":
      // A managed repo's `.dispatch/` config was (re)loaded. Phase 1 syncs
      // the store (a `project-update` follows when authored fields change). Feed
      // the Project config view's store so it live-updates on a watcher edit /
      // scaffold / import. Refresh the agent/mode picker lists so config-authored
      // agents/modes appear/update live after an edit to `.dispatch/` (no
      // restart, next turn picks up).
      useConfig.getState().set(evt.projectId, {
        sourceDir: evt.sourceDir,
        config: evt.config,
        errors: evt.errors,
      });
      void Promise.all([api.agents.list(), api.modes.list()])
        .then(([agents, modes]) =>
          useProjects.getState().setConfigLists({ agents, modes }),
        )
        .catch(() => {
          /* best-effort — the next hydrate/reconnect will resync the pickers */
        });
      return;

    case "memory-update":
      // A memory was created/updated (agent `remember` or a panel edit) — upsert
      // it so the Memory panel live-updates without a refetch.
      useMemory.getState().upsert(evt.memory);
      return;

    case "memory-deleted":
      useMemory.getState().remove(evt.projectId, evt.name);
      return;

    case "artifact-updated":
      // A pane following "latest" moves on this even when the transcript card
      // that used to be its only signal never rendered (scrolled away, a
      // collapsed tool group, another chat entirely).
      useArtifactView.getState().noteLatest(evt.chatId, evt.artifactId, evt.version);
      preloadOnArtifactUpdated(evt);
      return;

    case "usage-update":
      // Server polled subscription usage (5h + weekly) — refresh the header meter.
      useUsage.getState().set(evt.usage);
      return;

    case "update-available":
      // The poller found a newer release. Pushed rather than polled by the
      // client because the check runs on an hours-long interval, and a tab left
      // open would otherwise never learn about it.
      useUpdate.getState().set(evt.status);
      return;

    case "restart-resume":
      // The boot pass finished (or its banner was undone elsewhere). Pushed
      // because a tab that was open across the restart reconnects BEFORE the
      // resumes land — polling for it would mean either a wasted timer or a
      // banner that never appears in the tab most likely to be watching.
      useRestartResume.getState().set(evt.status);
      return;

    case "scheduler":
      // Running/queued membership or the pause changed. Pushed (coalesced
      // server-side) so the panel is live without a poll.
      useScheduler.getState().set(evt.snapshot);
      return;

    case "notice":
      useNotices.getState().push({
        level: evt.level,
        text: evt.text,
        chatId: evt.chatId,
      });
      return;

    // Consumed by `WsClient` before it ever reaches this reducer — it is about
    // one socket's liveness, not about any store. Present so the exhaustive
    // check below keeps meaning something.
    case "pong":
      return;

    // A plugin's own event for its client half. No store reads it: the client
    // plugin host receives it through the event tap below and routes it by
    // `plugin` (plugins/host.ts). Listed so the exhaustive check still holds.
    case "plugin-event":
      return;

    // Same route: `plugins/settings.ts` (host.settings) and the Settings pane
    // each tap it; no store holds plugin settings.
    case "plugin-settings":
      return;

    // The browser live-preview presence hint (shared/browser-preview.ts). A
    // hint only: the chat on screen re-probes when it changes (useBrowserProbe).
    case "chat-browser":
      useBrowserPreview.getState().notePresence(evt.chatId, evt.servers);
      return;

    case "send-ack":
      if (evt.error) usePendingSends.getState().fail(evt.chatId, evt.clientId, evt.error);
      else usePendingSends.getState().settle(evt.chatId, evt.clientId);
      return;

    case "error":
      useNotices.getState().push({
        level: "error",
        text: evt.message,
        detail: evt.detail,
        chatId: evt.chatId,
      });
      return;

    default: {
      const _exhaustive: never = evt;
      void _exhaustive;
      return;
    }
  }
}
