/**
 * Fills every store from the server each time the socket opens, and tries again
 * when that fails. Owns the two retry timers and the count of connects that tells
 * a late answer from a current one.
 *
 * The order matters: several bugs fixed here were one step in the wrong place.
 * `recording/recordings/connect.txt` is that order written down, and a test.
 */
import { api } from "../lib/api.js";
import { setAttentionBadge } from "../lib/browserNotify.js";
import { useConnection } from "./connection.js";
import { useProjects } from "./projects.js";
import { useChats } from "./chats.js";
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
import { useSubscriptions } from "./subscriptions.js";
import { useUpdate } from "./update.js";
import { useRestartResume } from "./restartResume.js";
import { useScheduler } from "./scheduler.js";
import { useModels } from "./models.js";
import { useSettings } from "./settings.js";
import { useSidebarGroups } from "./sidebarGroups.js";
import { useHarnesses } from "./harnesses.js";
import { useView } from "./view.js";
import { loadExemptions, restorePendingPermissions } from "./liveSession.js";
import { loadWakes } from "./wakes.js";
import { ensureProjectPanels, forgetLoadedPanels } from "./projectLoads.js";
import { ensureChatMessages, forgetLoadedTranscripts } from "./transcriptLoads.js";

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
 * (it took 6.8s on a pegged machine) emptied it. Open PRs crept back as the sweep re-announced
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
    const prs = await api.prs.listed().catch(() => null);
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
  let projects, agents, modes, chats, attention, runners, terminals, prs, settings;
  // A boot milestone for the splash: the socket's work is under way, which is a
  // round trip before `noteHydrated` below can say it finished.
  useConnection.getState().noteHydrating(true);
  // Before the request goes out, so nothing the socket delivers while the batch
  // is in flight can be overwritten by the snapshot — see `journal` there.
  const attentionSync = useAttention.getState().beginSync();
  const settingsBefore = [useSettings.getState().app, useAttention.getState().filter];
  try {
    [projects, agents, modes, chats, attention, runners, terminals, prs, settings] = await Promise.all([
      api.projects.list(),
      api.agents.list(),
      api.modes.list(),
      api.chats.list(),
      api.attention.list(),
      api.runners.list(),
      api.terminals.list().catch(() => []),
      // The PRs these chats show, the open ones and those with no chat. Non-gating
      // like the terminals roster, and cheap: it's a read of the server's own store,
      // not a `gh` call. The rest of the catalog waits for something that shows it.
      //
      // `null`, not `[]`: see `hydratePrsUntilLanded`.
      api.prs.listed().catch(() => null),
      // Waited for because the sidebar's layout is in it: applied after the splash
      // lifts, the built-in groups would be drawn first and then jump. Failing costs
      // the settings and not the boot; every reader has a default.
      api.settings.get().catch(() => null),
    ]);
  } catch (err) {
    useAttention.getState().abortSync(attentionSync);
    useConnection.getState().noteHydrateFailed(err instanceof Error ? err.message : String(err));
    useConnection.getState().noteHydrating(false);
    return false;
  }

  const prevProject = useProjects.getState().activeProjectId;
  const prevChat = useChats.getState().activeChatId;
  const prevGroup = useSidebarGroups.getState().opened;
  // Has this tab EVER had the app's data? Read here because `noteHydrated` at
  // the bottom of this function is what flips it, and it is one-way — never
  // cleared on a disconnect, which is exactly the distinction the phone's
  // landing below needs. See the `hydrated` docblock in stores/connection.
  const firstHydrate = !useConnection.getState().hydrated;

  // Every chat has to re-read its transcript from the server, because we stopped
  // receiving its events for however long the socket was down. Mark them all
  // unloaded — but DON'T drop the windows themselves (see below); the resident
  // rows are what `setForChat` splices the fresh snapshot into.
  forgetLoadedTranscripts();
  forgetLoadedPanels();
  if (settings) {
    // A save here, or a queue filter another window saved, can land while the batch is
    // out, and this answer is from before it. Then it is asked again: nothing would
    // send the newer one a second time.
    const { app } = useSettings.getState();
    if (app === settingsBefore[0] && useAttention.getState().filter === settingsBefore[1]) {
      useSettings.getState().apply(settings);
    } else {
      void api.settings.get().then((s) => useSettings.getState().apply(s)).catch(() => {});
    }
  }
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
  // The app default's catalogue, when there is a default — no provider
  // named means no catalogue, not Claude's (#426).
  const harness = settings?.harness?.defaultHarness;
  if (harness) {
    void api.models
      .list(harness)
      .then((models) => useModels.getState().setModels(models, harness))
      .catch(() => {});
  }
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
  useMemory.getState().forgetLoaded();
  useMcp.getState().reset();
  useConfig.getState().reset();
  usePanels.getState().hydrate({ worktrees: [], diffs: {}, prs: [], workflowRuns: [] });

  // Keep the user where they were after a reconnect.
  if (prevProject && projects.some((p) => p.id === prevProject)) {
    useProjects.getState().setActiveProject(prevProject);
    // The hydrate can pass through another project on the way back to this one, when
    // another tab was the last to pick. That is no switch, so the open group stays.
    useSidebarGroups.setState({ opened: prevGroup });
  }
  if (prevChat && chats.some((c) => c.id === prevChat)) {
    useChats.getState().setActiveChat(prevChat);
  }
  // The two hydrates above pick their selections from independent lists (the
  // remembered-or-first project, and the globally-most-recent chat), so on a
  // first load they can land in different projects. Snap the chat back into the
  // focused project.
  reconcileActiveChat();
  // A project switch leaves its Home page with no chat open, and a reconnect there is no
  // reason to open one: the phone's Chats button would then go to a chat nobody picked.
  if (!firstHydrate && !prevChat && useView.getState().view === "project-home") {
    useChats.getState().setActiveChat(null);
  }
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
  if (activeProject) void ensureProjectPanels(activeProject);
  const activeChat = useChats.getState().activeChatId;
  if (activeChat) void ensureChatMessages(activeChat);
  // …and re-read whether that chat is running with a guard lifted. The store
  // dropped every exemption on hydrate (see `useChats.hydrate`), so without this
  // a reconnect leaves an unguarded chat looking guarded until the next grant.
  if (activeChat) void loadExemptions(activeChat);
  // …and what is queued to wake it, which may have been sent or cancelled meanwhile.
  if (activeChat) void loadWakes(activeChat);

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
