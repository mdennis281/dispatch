/**
 * Store barrel + the two integration seams the rest of the app uses:
 *
 *   hydrateFromMock() — seed every store from the offline fixture so the shell
 *                       renders realistically with no backend (today).
 *   applyServerEvent() — the single reducer that maps a parsed WsServerEvent to
 *                       the right store mutation. lib/ws.ts calls this for every
 *                       frame; 2b keeps the fixture seed OR replaces it with a
 *                       REST snapshot, but this dispatch path is already live.
 */
import type {
  PermissionRequest,
  WsServerEvent,
  WorktreeInfo,
  PRInfo,
  WorkflowRun,
  AttentionItem,
} from "@dispatch/shared";

import { api, ApiError } from "../lib/api.js";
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
import { reconcileActiveChat, openPicker } from "./navigation.js";
import { useMessages } from "./messages.js";
import { useAttention } from "./attention.js";
import { useRunners } from "./runners.js";
import { useTerminals } from "./terminals.js";
import { usePanels } from "./panels.js";
import { usePrs } from "./prs.js";
import { useMemory } from "./memory.js";
import { useMcp } from "./mcp.js";
import { useConfig } from "./config.js";
import { useCheckpoints } from "./checkpoints.js";
import { useNotices } from "./notices.js";
import { useUsage } from "./usage.js";
import { useSubscriptions } from "./subscriptions.js";
import { useSshKeys } from "./sshKeys.js";
import { useUpdate } from "./update.js";
import { useRestartResume } from "./restartResume.js";
import { useScheduler } from "./scheduler.js";
import { useModels } from "./models.js";
import { useSettings } from "./settings.js";
import { useHarnesses } from "./harnesses.js";
import { usePendingSends } from "./pendingSends.js";
import { useArtifactView } from "./artifacts.js";
import { useBrowserPreview } from "./browserPreview.js";
import { takeoverControlRequest } from "../lib/browserTakeover.js";
import { preloadOnArtifactUpdated } from "../lib/artifactPreload.js";

import {
  MOCK_PROJECTS,
  MOCK_AGENTS,
  MOCK_MODES,
  MOCK_CHATS,
  MOCK_MESSAGES,
  MOCK_ATTENTION,
  MOCK_RUNNERS,
  MOCK_RUNNER_LOGS,
  MOCK_WORKTREES,
  MOCK_WORKTREE_DIFF,
  MOCK_PRS,
  MOCK_PR_RECORDS,
  MOCK_WORKFLOW_RUNS,
} from "../lib/mock.js";

export { useConnection } from "./connection.js";
export type { ConnState } from "./connection.js";
export { useProjects, useActiveProject } from "./projects.js";
export { useChats, useProjectChats } from "./chats.js";
export { useMessages, useChatMessages, useChatPage, useStreamRows } from "./messages.js";
export type { StreamRow, ChatPage } from "./messages.js";
export { useAttention } from "./attention.js";
export { useRunners } from "./runners.js";
export { useTerminals } from "./terminals.js";
export { usePanels } from "./panels.js";
export { usePrs, useAllPrs, selectPrs } from "./prs.js";
export { useMemory, useProjectMemories } from "./memory.js";
export { useGit, useGitChangeCount, changeCount } from "./git.js";
export type { GitSelection, GitTab } from "./git.js";
export { useCheckpoints, useHasCheckpoint } from "./checkpoints.js";
export { useNotices } from "./notices.js";
export type { Toast, NoticeLevel } from "./notices.js";
export { useUsage } from "./usage.js";
export { useSubscriptions } from "./subscriptions.js";
export { useUpdate } from "./update.js";
export { useRestartResume } from "./restartResume.js";
export { useModels } from "./models.js";
export { useSettings } from "./settings.js";
export { useHarnesses } from "./harnesses.js";
export { useTheme, watchSystemTheme } from "./theme.js";
export type { ThemePref, ResolvedTheme } from "./theme.js";

/** Seed all stores from the offline fixture (call once at boot). */
export function hydrateFromMock(): void {
  useProjects.getState().hydrate({
    projects: MOCK_PROJECTS,
    agents: MOCK_AGENTS,
    modes: MOCK_MODES,
  });
  useChats.getState().hydrate(MOCK_CHATS);
  // The REGISTRY rows, not the panel's `PRInfo`. The sidebar's tree joins a
  // reviewer chat to its parent through `reviewOf` -> `PrRecord.chatId`, so
  // without this the fixture's reviewers sit at the top level and the nesting
  // looks broken in exactly the shell it exists to be designed in.
  usePrs.getState().hydrate(MOCK_PR_RECORDS);
  useMessages.getState().hydrate(MOCK_MESSAGES);
  useAttention.getState().hydrate(MOCK_ATTENTION);
  useRunners.getState().hydrate(MOCK_RUNNERS, MOCK_RUNNER_LOGS);
  usePanels.getState().hydrate({
    worktrees: MOCK_WORKTREES,
    diffs: MOCK_WORKTREE_DIFF,
    prs: MOCK_PRS,
    workflowRuns: MOCK_WORKFLOW_RUNS,
  });
}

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

/* =============================================================== live data */

/** Chats whose transcript we've already fetched this session (reset on hydrate). */
const loadedChats = new Set<string>();

// Coalesced turn-end refresh of the ACTIVE project's panels (worktrees/diffs/PRs).
// Multiple chats finishing close together collapse into one refetch.
let turnEndRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let turnEndRefreshProject: string | null = null;

/** Refresh the active project's panels shortly after one of its chats' turns ends. */
function scheduleTurnEndRefresh(chatId: string): void {
  const projectId = useChats.getState().byId[chatId]?.projectId ?? null;
  // Only refresh what the user is actually looking at; a switch re-hydrates the rest.
  if (!projectId || projectId !== useProjects.getState().activeProjectId) return;
  turnEndRefreshProject = projectId;
  if (turnEndRefreshTimer) return;
  turnEndRefreshTimer = setTimeout(() => {
    turnEndRefreshTimer = null;
    const pid = turnEndRefreshProject;
    turnEndRefreshProject = null;
    if (pid) void loadProjectPanels(pid);
  }, 400);
}

/** The pending retry of a failed snapshot, if any. */
let hydrateRetryTimer: ReturnType<typeof setTimeout> | null = null;
/** Bumped per `hello`, so a failure from an older connect cannot re-arm a retry. */
let hydrateGeneration = 0;

/**
 * `hydrateFromServer`, retried until it lands or the socket drops.
 *
 * A failed snapshot used to be final until the NEXT `hello`. With a healthy
 * socket that may never come, and the app shell is gated on `hydrated` (see
 * App.tsx) — so one request that lost a race with a server stall would leave a
 * first boot on the loading screen, and before that gate on an empty shell, for
 * as long as the socket happened to stay up. Backs off to `HYDRATE_RETRY_MAX_MS`
 * because the usual cause is a server too busy to answer, and hammering it is
 * not how that gets better.
 *
 * Stops when the socket is no longer open: the reconnect's own `hello` calls
 * this again, and that one supersedes any retry still pending here.
 */
const HYDRATE_RETRY_BASE_MS = 1_000;
const HYDRATE_RETRY_MAX_MS = 10_000;
export async function hydrateUntilLanded(
  attempt = 0,
  generation = ++hydrateGeneration,
): Promise<void> {
  if (hydrateRetryTimer) {
    clearTimeout(hydrateRetryTimer);
    hydrateRetryTimer = null;
  }
  if (await hydrateFromServer()) return;
  if (generation !== hydrateGeneration) return;
  if (useConnection.getState().state !== "open") return;
  hydrateRetryTimer = setTimeout(
    () => {
      hydrateRetryTimer = null;
      void hydrateUntilLanded(attempt + 1, generation);
    },
    Math.min(HYDRATE_RETRY_BASE_MS * 2 ** attempt, HYDRATE_RETRY_MAX_MS),
  );
}

/** The pending retry of a failed PR-roster fetch, if any. */
let prsRetryTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Re-fetch the PR roster after the snapshot's copy of it failed.
 *
 * The roster's failure used to be `.catch(() => [])` fed straight into
 * `usePrs.hydrate`, which REPLACES the store — so one failed read under load
 * (`/api/prs` ships every PR the install has tracked, and took 6.8s on a
 * pegged machine) emptied it. Open PRs crept back as the sweep re-announced
 * them; merged and closed ones are never polled again, so they stayed gone, and
 * every reviewer of one fell out of its parent to the top level of the chat
 * tree until the next full reload. A failure now leaves the store as it was
 * and retries here, on the same backoff and the same supersession rule as
 * {@link hydrateUntilLanded}.
 */
async function hydratePrsUntilLanded(attempt: number, generation: number): Promise<void> {
  if (prsRetryTimer) {
    clearTimeout(prsRetryTimer);
    prsRetryTimer = null;
  }
  if (attempt > 0) {
    const prs = await api.prs.list().catch(() => null);
    if (generation !== hydrateGeneration) return;
    if (prs) {
      usePrs.getState().hydrate(prs);
      return;
    }
  }
  if (useConnection.getState().state !== "open") return;
  prsRetryTimer = setTimeout(
    () => {
      prsRetryTimer = null;
      void hydratePrsUntilLanded(attempt + 1, generation);
    },
    Math.min(HYDRATE_RETRY_BASE_MS * 2 ** attempt, HYDRATE_RETRY_MAX_MS),
  );
}

/**
 * REST-hydrate the authoritative snapshot into every store. Config lists always
 * load; the per-project/per-chat deep views (worktrees, PRs, Actions, transcript)
 * load best-effort so a slow/failed `git`/`gh` never blocks the app. Preserves
 * the user's active project/chat across a reconnect. Returns false only when the
 * core lists are unreachable (backend down) — the caller then keeps the mock.
 */
export async function hydrateFromServer(): Promise<boolean> {
  let projects, agents, modes, chats, attention, runners, terminals, prs;
  // A boot milestone for the splash: the socket's work is under way, which is a
  // round trip before `noteHydrated` below can say it finished.
  useConnection.getState().noteHydrating(true);
  // Before the request goes out, so nothing the socket delivers while the batch
  // is in flight can be overwritten by the snapshot — see `journal` there.
  const attentionSync = useAttention.getState().beginSync();
  try {
    [projects, agents, modes, chats, attention, runners, terminals, prs] = await Promise.all([
      api.projects.list(),
      api.agents.list(),
      api.modes.list(),
      api.chats.list(),
      api.attention.list(),
      api.runners.list(),
      api.terminals.list().catch(() => []),
      // The PR catalog. Non-gating like the terminals roster, and cheap: it's a
      // read of the server's own store, not a `gh` call — which is exactly why
      // the PRs tab can render on open with no fetch of its own.
      //
      // `null`, not `[]`: see `hydratePrsUntilLanded`.
      api.prs.list().catch(() => null),
    ]);
  } catch (err) {
    useAttention.getState().abortSync(attentionSync);
    useConnection.getState().noteHydrateFailed(err instanceof Error ? err.message : String(err));
    useConnection.getState().noteHydrating(false);
    return false;
  }

  const prevProject = useProjects.getState().activeProjectId;
  const prevChat = useChats.getState().activeChatId;
  // Has this tab EVER had the app's data? Read here because `noteHydrated` at
  // the bottom of this function is what flips it, and it is one-way — never
  // cleared on a disconnect, which is exactly the distinction the phone's
  // landing below needs. See the `hydrated` docblock in stores/connection.
  const firstHydrate = !useConnection.getState().hydrated;

  // Every chat has to re-read its transcript from the server, because we stopped
  // receiving its events for however long the socket was down. Mark them all
  // unloaded — but DON'T drop the windows themselves (see below); the resident
  // rows are what `setForChat` splices the fresh snapshot into.
  loadedChats.clear();
  useProjects.getState().hydrate({ projects, agents, modes });
  // Best-effort: refresh the composer's model picker from the server, which
  // reads the live list off the Claude Code runtime. Kept out of the gating
  // fetch above because that read spawns a short-lived probe subprocess and must
  // never block the app — the store keeps its fallback seed on failure.
  // What the load cap is holding back, per project. Best-effort and non-gating:
  // it only decides whether the sidebar offers a "N older" footer, so a failure
  // costs the affordance and nothing else.
  void api.chats
    .totals()
    .then(({ totals, limit }) => useChats.getState().noteTotals(totals, limit))
    .catch(() => {});
  void api.harnesses
    .list()
    .then((h) => useHarnesses.getState().setHarnesses(h))
    .catch(() => {});
  // The login accounts behind the composer's account picker and the usage
  // gauge. Best-effort for the same reason: without it both simply stay on the
  // provider's default account.
  void useSubscriptions.getState().load();
  // Same treatment for the app settings the transcript consults (the
  // injected-context default): best-effort, never gating, and it falls back to
  // "off" — which is also what the setting defaults to server-side.
  void api.settings
    .get()
    .then((s) => {
      useSettings.getState().apply(s);
      // `apply` hands the queue filter to the attention store, which may have
      // hydrated before this request landed — so the badge is re-stamped off the
      // newly filtered list rather than the unfiltered one it was set from.
      void setAttentionBadge(useAttention.getState().visible.length);
      // The app default's catalogue, when there is a default — no provider
      // named means no catalogue, not Claude's (#426).
      const harness = s.harness?.defaultHarness;
      if (!harness) return;
      return api.models
        .list(harness)
        .then((models) => useModels.getState().setModels(models, harness));
    })
    .catch(() => {});
  // Whether a newer release exists. Best-effort and never gating: an older
  // server has no /api/update at all, and the surfaces all render nothing
  // until a status arrives. Live `update-available` events keep it fresh.
  void useUpdate.getState().load();
  // What the last restart did to chats that were mid-turn. Same best-effort
  // shape: an older server has no route and the card simply never renders.
  void useRestartResume.getState().load();
  // Whether a pause is holding everything, and what is running vs queued.
  void useScheduler.getState().load();
  useChats.getState().hydrate(chats);
  useAttention.getState().hydrate(attention, attentionSync);
  // The badge is OS state that outlives the page: a launch that found nothing
  // waiting has to actively clear the count a previous session left on the icon.
  void setAttentionBadge(useAttention.getState().visible.length);
  useRunners.getState().hydrate(runners, {});
  useTerminals.getState().hydrate(terminals, {});
  // Where shells can run besides here. Best-effort and non-gating: an older
  // server has no route, and "no backends" is exactly what it means anyway.
  void api.terminals
    .backends()
    .then((r) => useTerminals.getState().setBackends(r.backends, r.ports))
    .catch(() => {});
  if (prs) {
    if (prsRetryTimer) clearTimeout(prsRetryTimer);
    prsRetryTimer = null;
    usePrs.getState().hydrate(prs);
  } else {
    void hydratePrsUntilLanded(0, hydrateGeneration);
  }
  // NOT `useMessages.hydrate({})`. Blanking every transcript here is what made a
  // reconnect feel like a page refresh: the open chat's rows went to `[]`, the
  // scroll container collapsed, and the refetch below landed the reader back at
  // the bottom of a chat they were reading the middle of. The windows stay; the
  // refetch reconciles them in place. Only the streaming buffers have to go —
  // nothing will ever deliver the rest of a delta we stopped listening for.
  useMessages.getState().resetStreaming();
  useCheckpoints.getState().reset();
  useMemory.getState().reset();
  useMcp.getState().reset();
  useConfig.getState().reset();
  usePanels.getState().hydrate({ worktrees: [], diffs: {}, prs: [], workflowRuns: [] });

  // Keep the user where they were after a reconnect.
  if (prevProject && projects.some((p) => p.id === prevProject)) {
    useProjects.getState().setActiveProject(prevProject);
  }
  if (prevChat && chats.some((c) => c.id === prevChat)) {
    useChats.getState().setActiveChat(prevChat);
  }
  // The two hydrates above pick their selections from independent lists (the
  // remembered-or-first project, and the globally-most-recent chat), so on a
  // first load they can land in different projects. Snap the chat back into the
  // focused project.
  reconcileActiveChat();
  // A PHONE boots onto the list, not into a conversation.
  //
  // `reconcileActiveChat` prefers to keep a selection, and on a first load the
  // only selection there is came from `useChats.hydrate` taking `order[0]` —
  // the globally most recent chat. On a desktop that lands you beside a sidebar
  // you can read; at `sm` it lands you INSIDE a transcript you did not ask for,
  // with the list that would have explained it off-canvas, and it looked for
  // all the world like the app had restored something. `openPicker` is a no-op
  // above `sm`, so the wide layouts are untouched.
  //
  // Guarded on `firstHydrate` so this is a BOOT only. This function also runs
  // on every WebSocket reconnect, where the two lines above exist specifically
  // to put the reader back where they were — dropping them onto the chat list
  // because the socket blipped mid-turn would be far worse than the landing
  // this fixes.
  //
  // Deliberately not `!prevChat`, which reads as "nothing was open a moment
  // ago" and is true of more than a boot: delete the last chat in a project and
  // you are left on the empty state with the drawer shut, and the next
  // reconnect would have yanked you onto the full-screen picker for it.
  if (firstHydrate) openPicker();

  const activeProject = useProjects.getState().activeProjectId;
  if (activeProject) void loadProjectPanels(activeProject);
  const activeChat = useChats.getState().activeChatId;
  if (activeChat) void ensureChatMessages(activeChat);
  // …and re-read whether that chat is running with a guard lifted. The store
  // dropped every exemption on hydrate (see `useChats.hydrate`), so without this
  // a reconnect leaves an unguarded chat looking guarded until the next grant.
  if (activeChat) void loadExemptions(activeChat);

  // Re-materialize open permission/question cards dropped by the transcript wipe
  // above (see {@link restorePendingPermissions}).
  void restorePendingPermissions();

  // The shell now has real rows in it, which is what the boot splash waits for.
  // Set at the END, after every gating store has been filled: the point of the
  // flag is that uncovering the app here shows a finished screen rather than a
  // sidebar mid-populate. The best-effort loads kicked off above are deliberately
  // NOT waited on — they are the ones that may never answer.
  useConnection.getState().noteHydrated();
  useConnection.getState().noteHydrating(false);

  return true;
}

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
 * How many rows an initial transcript open pulls. The transcript is a WINDOW, not
 * the whole history: a long chat runs to thousands of rows / megabytes, and both
 * the fetch and the resulting DOM scale with it. Older rows page in on scroll.
 */
export const TRANSCRIPT_PAGE_SIZE = 150;

/** How many chats' transcripts stay resident (LRU) before older ones are evicted. */
const TRANSCRIPT_CACHE_SIZE = 3;

/**
 * Attempts (1 try + 2 retries) and the backoff between them: ~0.3s, then ~0.9s.
 *
 * Sized against what actually goes wrong. The server stalls its event loop for
 * whole seconds under load — `perf.log` on a busy box records single stalls of
 * 3.7–5.1 s — and a transcript read is the most expensive route it serves, so
 * the failures this recovers from are transient by construction: a request that
 * lost a race with a stall, a reverse proxy that gave up, a file momentarily
 * locked by a scanner. Two retries spans about 1.2 s of that, which is long
 * enough to outlast the common case and short enough that a genuinely broken
 * server still reaches the error state promptly rather than spinning.
 */
const TRANSCRIPT_RETRY_ATTEMPTS = 3;
const TRANSCRIPT_RETRY_BASE_MS = 300;

/**
 * Is this failure worth trying again?
 *
 * A 4xx is the server's considered answer — a deleted chat (404), a rejected
 * token (401) — and will say the same thing three times. A 5xx or a bare
 * network rejection is the box being overwhelmed, which is precisely the case
 * that resolves on its own. Retrying the first kind would turn a crisp "this
 * chat is gone" into a three-second hang.
 */
function isRetryable(err: unknown): boolean {
  return !(err instanceof ApiError) || err.status >= 500;
}

/**
 * One transcript fetch, retried through transient failure.
 *
 * The server half of this bug got the same treatment (`retryOnContention` in
 * `store/fsq.ts`), and both are needed: the server can only retry what reaches
 * it, and a request lost to a stalled loop or a proxy timeout never did.
 */
async function withTranscriptRetry<T>(fetchPage: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchPage();
    } catch (err) {
      if (attempt >= TRANSCRIPT_RETRY_ATTEMPTS - 1 || !isRetryable(err)) throw err;
      await new Promise((r) => setTimeout(r, TRANSCRIPT_RETRY_BASE_MS * 3 ** attempt));
    }
  }
}

/** Most-recently-opened chat ids, newest first (drives transcript eviction). */
let recentChats: string[] = [];

/** Record a chat open and drop transcripts beyond the LRU window. */
function touchChat(chatId: string): void {
  recentChats = [chatId, ...recentChats.filter((id) => id !== chatId)].slice(
    0,
    TRANSCRIPT_CACHE_SIZE,
  );
  const keep = new Set(recentChats);
  // A chat that's been evicted must re-fetch on its next open, so drop its
  // "already loaded" mark in lockstep with the store eviction.
  for (const id of loadedChats) if (!keep.has(id)) loadedChats.delete(id);
  useMessages.getState().evictExcept(recentChats);
}

/**
 * A pending `request_browser_takeover` card raises the viewer's take-control
 * prominence for its chat (see `BrowserControlRequest`). It never opens the
 * pane or turns control on — that stays the human's move.
 */
function noteTakeoverCard(request: PermissionRequest): void {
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

/**
 * Lazily fetch the NEWEST page of a chat's transcript + its rollback anchors
 * (once per session, until evicted). Older rows load on demand via
 * {@link loadOlderMessages}.
 */
export async function ensureChatMessages(chatId: string): Promise<void> {
  touchChat(chatId);
  if (loadedChats.has(chatId)) return;
  loadedChats.add(chatId);
  useMessages.getState().setPage(chatId, { load: "loading" });
  try {
    const messages = await withTranscriptRetry(() =>
      api.chats.messages(chatId, { limit: TRANSCRIPT_PAGE_SIZE }),
    );
    // A FULL page means the window is capped, so assume there's more above; a
    // short page proves we already hold the whole transcript.
    // A send whose live echo fell into a reconnect gap is in this page; its
    // ghost goes now, in the same tick, rather than sitting beside its own row.
    usePendingSends.getState().reconcile(chatId, messages);
    useMessages.getState().setForChat(chatId, messages, {
      hasMore: messages.length >= TRANSCRIPT_PAGE_SIZE,
      load: "ready",
    });
    // The snapshot never contains a still-open permission card, so re-open of a
    // chat blocked on one has to put it back explicitly.
    void restorePendingPermissions(chatId);
    const checkpoints = await api.chats.checkpoints(chatId).catch(() => []);
    useCheckpoints.getState().hydrate(chatId, checkpoints.map((c) => c.messageId));
  } catch {
    loadedChats.delete(chatId); // allow a retry on the next open
    // Say so. Leaving this `idle` is what rendered a failed load as "No messages
    // yet" — see {@link ChatPage.load}.
    useMessages.getState().setPage(chatId, { load: "failed" });
  }
}

/**
 * Re-run a transcript load the user is already looking at (the error state's
 * "Retry", and the reconnect path).
 *
 * Clears the "already loaded" mark first: without that, `ensureChatMessages`
 * returns immediately and the button does nothing. Separate from the automatic
 * retries inside the fetch because this one is a deliberate human act — it
 * starts a fresh budget rather than continuing a spent one.
 */
export async function reloadChatMessages(chatId: string): Promise<void> {
  loadedChats.delete(chatId);
  await ensureChatMessages(chatId);
}

/**
 * Page in the rows ABOVE the current window (the user scrolled to the top of the
 * transcript). No-op when there's nothing older or a page is already in flight.
 */
export async function loadOlderMessages(chatId: string): Promise<void> {
  const store = useMessages.getState();
  const page = store.pages[chatId];
  if (!page?.hasMore || page.loadingOlder) return;
  const oldest = store.byChat[chatId]?.[0];
  if (!oldest) return;

  store.setPage(chatId, { loadingOlder: true });
  try {
    const older = await api.chats.messages(chatId, {
      limit: TRANSCRIPT_PAGE_SIZE,
      beforeId: oldest.id,
    });
    useMessages.getState().prependForChat(chatId, older, {
      hasMore: older.length >= TRANSCRIPT_PAGE_SIZE,
      loadingOlder: false,
    });
  } catch {
    // Keep `hasMore` so the sentinel can retry on the next scroll.
    useMessages.getState().setPage(chatId, { loadingOlder: false });
  }
}

/**
 * Fetch the verbatim rows behind lean (clipped) ones — the transcript ships tool
 * payloads as previews, and expanding a card needs the real thing. Best-effort:
 * on failure the card keeps showing its preview.
 */
export async function hydrateFullRows(chatId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    const rows = await api.chats.messagesFull(chatId, ids);
    useMessages.getState().replaceRows(chatId, rows);
  } catch {
    /* the preview stays; expanding again retries */
  }
}

/**
 * Hydrate whichever half of a tool call the transcript clipped: the call's
 * input, its result, or both. Four run-group cards built this id list by hand
 * before opening their detail view.
 */
export function hydrateToolCall(
  use: { id: string; chatId: string; inputOmitted?: boolean },
  result?: { id: string; contentOmitted?: boolean },
): Promise<void> {
  const ids: string[] = [];
  if (use.inputOmitted) ids.push(use.id);
  if (result?.contentOmitted) ids.push(result.id);
  return hydrateFullRows(use.chatId, ids);
}

/** Load the right-panel views (worktrees, PRs, Actions) for a project. */
export async function loadProjectPanels(projectId: string): Promise<void> {
  // These reads can take seconds, so the human may be in another project by the
  // time one answers. Its rows would replace that project's.
  const left = () => useProjects.getState().activeProjectId !== projectId;
  const worktrees: WorktreeInfo[] = await api.worktrees.list(projectId).catch(() => []);
  if (left()) return;
  const prs: PRInfo[] = await api.github.prs(projectId, { state: "all", limit: 40 }).catch(() => []);
  if (left()) return;
  const workflowRuns: WorkflowRun[] = await api.github.runs(projectId, { limit: 20 }).catch(() => []);
  if (left()) return;
  usePanels.getState().hydrate({
    worktrees,
    diffs: usePanels.getState().diffs,
    prs,
    workflowRuns,
  });
  void loadProjectMemory(projectId);
}

/** Fetch a project's durable agent memory into the store (Memory panel spine). */
export async function loadProjectMemory(projectId: string): Promise<void> {
  try {
    const memories = await api.memory.list(projectId);
    useMemory.getState().setForProject(projectId, memories);
  } catch {
    /* a failed fetch just leaves the panel empty until the next attempt */
  }
}

/** Fetch + cache a worktree's diff-vs-base summary (stat line for the panel). */
export async function loadWorktreeDiff(
  worktreePath: string,
  base = "main",
): Promise<void> {
  try {
    const d = await api.worktrees.diff(worktreePath, base);
    usePanels.getState().setDiff(worktreePath, {
      additions: d.additions,
      deletions: d.deletions,
      files: d.files.map((f) => ({
        path: f.path,
        add: f.additions,
        del: f.deletions,
      })),
    });
  } catch {
    /* a git failure just means no diff summary for this worktree */
  }
}

let liveDisposers: (() => void)[] = [];

/**
 * Wire the data spine's reactive loads: when the active chat changes, lazy-load
 * its transcript; when the active project changes, refresh its panels. Idempotent
 * (restarts cleanly). Call once at boot; `ws.connect()` drives the actual hydrate
 * via the `hello` event.
 */
export function startLiveData(): void {
  stopLiveData();
  let lastChat = useChats.getState().activeChatId;
  liveDisposers.push(
    useChats.subscribe((s) => {
      // Track the CLEARED state too (a project switch closes the open chat):
      // otherwise `lastChat` stays pinned to the chat we just closed, and
      // re-opening it doesn't re-fetch a transcript the LRU may have evicted.
      if (s.activeChatId !== lastChat) {
        lastChat = s.activeChatId;
        if (s.activeChatId) void ensureChatMessages(s.activeChatId);
      }
    }),
  );
  let lastProject = useProjects.getState().activeProjectId;
  liveDisposers.push(
    useProjects.subscribe((s) => {
      if (s.activeProjectId && s.activeProjectId !== lastProject) {
        lastProject = s.activeProjectId;
        void loadProjectPanels(s.activeProjectId);
      }
    }),
  );
}

/** Tear down the live-data subscriptions. */
export function stopLiveData(): void {
  for (const d of liveDisposers) d();
  liveDisposers = [];
}
