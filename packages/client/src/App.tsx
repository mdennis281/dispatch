import { useEffect } from "react";
import { startSystemPolling } from "./stores/resources.js";
import { MessageSquareDashed, RotateCw } from "lucide-react";
import { TopBar } from "./components/layout/TopBar.js";
import { Sidebar } from "./components/layout/Sidebar.js";
import { RightPanel } from "./components/layout/RightPanel.js";
import { Drawer } from "./components/layout/Drawer.js";
import { BottomNav } from "./components/layout/BottomNav.js";
import { ChatView } from "./components/chat/ChatView.js";
import { CodeViewerHost } from "./components/monaco/index.js";
import { AgentRunHost } from "./components/agents/AgentRunHost.js";
import { WorkspaceView } from "./components/workspace/WorkspaceView.js";
import { ProcessesOverlay } from "./components/panels/ProcessesOverlay.js";
import { McpCatalogView } from "./components/mcp/McpCatalogView.js";
import { ProjectSettingsView } from "./components/config/ProjectSettingsView.js";
import { NewProjectView } from "./components/project/NewProjectView.js";
import { MemoryView } from "./components/memory/MemoryView.js";
import { GitView } from "./components/git/GitView.js";
import { CiView } from "./components/ci/CiView.js";
import { FilesView } from "./components/files/FilesView.js";
import { MetricsView } from "./components/metrics/MetricsView.js";
import { HomeView } from "./components/home/HomeView.js";
import { ProjectHomeView } from "./components/project-home/ProjectHomeView.js";
import { FilePickerHost } from "./components/files/FilePickerModal.js";
import { AppSettingsView } from "./components/settings/AppSettingsView.js";
import { ManageConfigDialog } from "./components/sidebar/ManageConfigDialog.js";
import { Toasts } from "./components/Toasts.js";
import { ShutdownScreen } from "./components/ShutdownScreen.js";
import { RestartingScreen } from "./components/RestartingScreen.js";
import { UpdatingScreen } from "./components/update/UpdatingScreen.js";
import { ConnectingScreen } from "./components/connection/ConnectingScreen.js";
import { BootScreen } from "./components/brand/BootScreen.js";
import { useConnection } from "./stores/connection.js";
import { hydrateUntilLanded } from "./stores/index.js";
import { Button } from "./components/ui/Button.js";

/** ~1 + 2 + 4s of backoff: long enough that a busy server is not reported as a fault. */
const HYDRATE_FAILURES_BEFORE_EXPLAINING = 3;
import { useChats } from "./stores/chats.js";
import { isGlobalProject } from "@dispatch/shared";
import { useProjects, useActiveProject } from "./stores/projects.js";
import { visibleChat } from "./stores/navigation.js";
import { isPluginView, setView, useView } from "./stores/view.js";
import { PluginPage } from "./plugins/PluginPage.js";
import { useLayout } from "./stores/layout.js";
import { useEdgeSwipe } from "./lib/useEdgeSwipe.js";
import { beginPanelDrag } from "./lib/swipeDrag.js";
import { swipeMove, runSwipe, swipeDrag } from "./components/layout/swipeNav.js";
import { AuthGate } from "./components/auth/AuthGate.js";
import { OAuthConsent } from "./components/auth/OAuthConsent.js";
import { useOAuthConsent } from "./stores/oauthConsent.js";
import { useAuth } from "./stores/auth.js";
import { SetupWizard } from "./components/setup/SetupWizard.js";
import { useSetup, shouldProbeSetup } from "./stores/setup.js";
import { ViewportDebug } from "./components/layout/ViewportDebug.js";
import { ShellEntranceMark } from "./components/layout/ShellEntranceMark.js";
import { startViewportTracking } from "./stores/viewport.js";
import { cn } from "./lib/cn.js";
import { isFullWindow } from "./lib/fullWindow.js";
import { RegionErrorBoundary } from "./components/ErrorBoundary.js";
import { ArtifactPaneHost } from "./components/artifacts/ArtifactPaneHost.js";
import { BrowserPaneHost } from "./components/browser/BrowserPane.js";
import { useAppKeybinds } from "./components/layout/useAppKeybinds.js";

/**
 * Empty state when no chat is open — including right after a project switch,
 * which closes the previous project's chat rather than leaving it on screen
 * beside the new project's sidebar.
 */
function NoChat() {
  const project = useActiveProject();
  return (
    <div className="flex h-full flex-1 flex-col items-center justify-center bg-app text-center">
      <span className="mb-3 flex size-11 items-center justify-center rounded-lg border border-line bg-panel-2 text-muted [&_svg]:size-5">
        <MessageSquareDashed />
      </span>
      <p className="text-base font-medium text-secondary">No chat selected</p>
      <p className="mt-0.5 text-xs text-muted">
        {project
          ? `Pick a chat from the sidebar, or start a new one in ${project.name}.`
          : "Pick a project from the sidebar to get started."}
      </p>
    </div>
  );
}

export default function App() {
  const activeProjectId = useProjects((s) => s.activeProjectId);
  // Only ever the active project's own chat — see visibleChat. Anything else
  // (another project's chat, an id that hasn't hydrated) falls through to the
  // empty state.
  const chat = useChats((s) => visibleChat(s, activeProjectId));
  const wanted = useView((s) => s.view);
  // Moved to the global project, or to none, with the page on screen: the chat is what is
  // under it. The store follows, or the sidebar would go on marking a page that is not there.
  const noHome = wanted === "project-home" && (!activeProjectId || isGlobalProject(activeProjectId));
  const view = noHome ? "chat" : wanted;
  useEffect(() => {
    if (noHome) setView("chat");
  }, [noHome]);
  // The surfaces that aren't ABOUT the active project take the whole window
  // under the top bar: see lib/fullWindow for which, and why.
  const fullWindow = isFullWindow(view);

  // Breakpoint (see lib/useBreakpoint + stores/layout). `lg` is the layout this
  // app has always had and must stay pixel-identical: both `Drawer`s are
  // `enabled={false}` there, which renders them as `display: contents` — no box,
  // no transform, the columns hand themselves straight back to the flex row.
  const mode = useLayout((s) => s.mode);
  const leftOpen = useLayout((s) => s.leftOpen);
  const moreOpen = useLayout((s) => s.moreOpen);
  const pane = useLayout((s) => s.pane);
  const setLeftOpen = useLayout((s) => s.setLeftOpen);
  const setPane = useLayout((s) => s.setPane);
  const pageDetail = useView((s) => s.pageDetail);

  // Every global shortcut (Settings → Keyboard) dispatches from one window
  // listener installed here, in the one component that is mounted for the life
  // of the shell.
  useAppKeybinds();

  /**
   * The phone's back/forward gesture: a swipe from the left edge unwinds the
   * stack (chat → chat picker → homepage), one from the right edge re-enters it.
   * See `swipeMove` for the stack itself and `lib/edgeSwipe` for what counts as
   * a swipe.
   *
   * Installed only at `sm` — above it every surface in that stack is inline or
   * absent — and only while no OVERLAY is up. An overlay (running processes,
   * the agent inspector) renders at the dialog layer above the nav, so moving
   * the shell underneath one would strand it over a screen it has nothing to do
   * with. Modals that aren't in this store are refused by the gesture itself,
   * which won't start inside an `aria-modal` subtree.
   */
  const overlay = useView((s) => s.overlay);
  const swipeEnabled = mode === "sm" && overlay === null;
  useEdgeSwipe(
    swipeEnabled,
    (dir) => {
      const move = swipeMove({ mode, view, pane, leftOpen, moreOpen, hasChat: !!chat, pageDetail }, dir);
      if (move) runSwipe(move);
    },
    // Asked once per gesture, at `touchstart`. The same `place` resolves the
    // move both here and at the commit — nothing in the shell can change
    // between them, because the only thing that moves meanwhile is the panel
    // this returns a grip on, and that is painted outside React.
    (dir) => {
      const target = swipeDrag(
        swipeMove({ mode, view, pane, leftOpen, moreOpen, hasChat: !!chat, pageDetail }, dir),
      );
      return target ? beginPanelDrag(target.panel, target.toOpen) : null;
    },
  );

  // Publishes `--dp-kb` (see below) and the raw readings behind `ViewportDebug`.
  useEffect(startViewportTracking, []);

  // Has this INSTALL ever been set up?
  //
  // Asked only once the auth state is both SETTLED and REAL, and re-asked
  // whenever that changes. Both halves of that guard are load-bearing, because
  // a failed probe latches `pending: false` (see stores/setup.ts) and this
  // effect is the only caller:
  //
  //   - `authSatisfied` — `/api/setup` sits behind the same bearer gate as
  //     every other route, so asking before a session exists 401s. Enable auth
  //     at step 1, reload, and the probe would fire while `AuthGate` is still
  //     showing the sign-in form; signing in would then drop you into an app
  //     with no project and no route back to the screen that makes one.
  //
  //   - `unreachable` — when `initializeAuth` can't reach the server it applies
  //     a PLACEHOLDER status and flags it (stores/auth.ts). The placeholder
  //     reads as "auth off, nobody signed in", which satisfies the check above,
  //     so without this the probe fires against a server that isn't there,
  //     fails, and latches. For a fresh install — auth off, the only state it
  //     can be in — the recovered status is identical to the placeholder in
  //     every field this effect reads, so `unreachable` flipping back to false
  //     is the ONLY edge that says "ask again". Boot the installed PWA off its
  //     cached shell with the server down, start the server, and the wizard
  //     would otherwise be gone until a manual reload.
  const setupPending = useSetup((s) => s.pending);
  const hydrateSetup = useSetup((s) => s.hydrate);
  const authReady = useAuth((s) => s.ready);
  const authEnabled = useAuth((s) => !!s.status?.enabled);
  const signedIn = useAuth((s) => !!s.user);
  const unreachable = useAuth((s) => s.unreachable);
  // Selected as four primitives and combined by a pure, TESTED predicate rather
  // than written inline — see `shouldProbeSetup`. CI does not run the e2e spec,
  // so a unit test is the only thing standing behind this condition.
  const canProbe = shouldProbeSetup({ ready: authReady, unreachable, authEnabled, signedIn });
  useEffect(() => {
    if (canProbe) void hydrateSetup();
  }, [canProbe, hydrateSetup]);

  // The header's CPU/memory pill. Runs for as long as the app is open — it has
  // to be THERE when someone glances at it — and it can afford to: the endpoint
  // behind it is `os.cpus()`/`os.freemem()`, ~0.2 ms with no subprocess. The
  // expensive per-chat scan is subscribed separately, only while something is
  // actually showing it.
  //
  // GATED ON A SESSION, for the same reason the setup probe above is and on the
  // same condition. This is the one poller mounted OUTSIDE `AuthGate`, so
  // without the guard an auth-enabled install sitting at the sign-in form would
  // poll a 401 endpoint every 2 s forever — and each tick is three requests,
  // not one, because `sessionFetch` answers a 401 by trying `/api/auth/refresh`
  // and retrying. `unreachable` is deliberately NOT part of the condition here:
  // unlike the probe, which latches on failure, a poller that finds the server
  // down should simply keep trying until it comes back.
  const canPoll = authReady && (!authEnabled || signedIn);
  useEffect(() => {
    if (canPoll) return startSystemPolling();
  }, [canPoll]);

  // A connector's authorization request (`#oauth=<nonce>`, stores/oauthConsent).
  // Rendered inside AuthGate — so a signed-out owner logs in first — and
  // INSTEAD of the shell: the person came from another application and the
  // only thing to decide is whether it may act as them.
  const consentNonce = useOAuthConsent((s) => s.nonce);

  // Has the shell ever had its rows? The REST snapshot lands a full round trip
  // after `/api/setup` answers — and on a loaded machine, many seconds after —
  // so rendering the shell on `setupPending === false` alone put "No project /
  // No chat selected" on screen as if that were the answer, until the sidebar
  // filled in around it. The splash waits for this too, but it is capped, and a
  // PWA opened before its server was up lifts it long before any of this; see
  // components/brand/BootScreen.tsx. One-way, so a reconnect never lands here.
  const shellReady = useConnection((s) => s.hydrated || s.mockSeeded || s.hydrateSkipped);
  // …but a server that handshakes and then keeps failing a core list would hold
  // that gate shut forever, behind a logo, with `ConnectingScreen` stood down
  // because `hello` landed. Before the gate that state was at least an empty
  // shell you could reach Settings from; so past a few failures, say what is
  // wrong and offer the way through. Retries keep running underneath either way.
  const hydrateFailures = useConnection((s) => s.hydrateFailures);
  const hydrateError = useConnection((s) => s.hydrateError);

  return (
    <>
      {/* OUTSIDE the auth gate, deliberately. An update restarts the server, so
          for part of it there is no session to authenticate against — inside the
          gate this screen was replaced by a login form partway through the very
          process it exists to narrate. It renders over everything either way,
          and watching your own update finish is not a privileged operation. */}
      <UpdatingScreen />
      {/* Outside the gate for the same reason, and a stronger one: a server this
          tab cannot reach is a server it cannot authenticate against either, so
          inside the gate the diagnosis would be replaced by a login form for the
          very host it is trying to tell you is unreachable. It stands down on
          its own whenever the shutdown or updating screens have a more specific
          answer — see its guards. */}
      <ConnectingScreen />
      <AuthGate>
      {/* ABOVE the first-run branch, because the setup wizard needs them too.
          All three render `null` when idle, so the shell path is unchanged.

          `FilePickerHost` is the one that actually broke: step 4 is the real
          `NewProjectView`, whose Browse button awaits a promise that only ever
          settles when this host renders the modal. With it mounted inside the
          shell branch — which the wizard REPLACES rather than covers — Browse
          did nothing at all, and not even Escape helped, because the component
          that handles Escape wasn't there. That left typing an absolute
          server-side path from memory as the only way to fill in the directory
          on a fresh install, which is the exact thing Browse exists to prevent.

          `Toasts` and `AgentRunHost` are the same bug with a smaller blast
          radius: "Created <name>" and the agent-task launcher's own toast were
          being pushed into a store nothing was rendering. */}
      <FilePickerHost />
      <AgentRunHost />
      <Toasts />
      {/* First run owns the whole window until it is finished — see SetupWizard.
          Rendered INSTEAD of the shell, not over it: there is no project and
          possibly no agent runtime behind it, so the shell would be four empty
          panels around an empty state.

          `null` is "haven't asked yet" and holds the same placeholder AuthGate
          uses, rather than falling through to the shell. Showing the app for one
          frame and then replacing it with a setup wizard is a worse first
          impression than a beat of "Starting Dispatch…", and the store races the
          probe against a deadline so this can't become a hang. */}
      {consentNonce ? (
        <OAuthConsent nonce={consentNonce} />
      ) : setupPending === null ? (
        <BootScreen />
      ) : setupPending ? (
        <SetupWizard />
      ) : !shellReady && hydrateFailures >= HYDRATE_FAILURES_BEFORE_EXPLAINING ? (
        <BootScreen caption="Couldn't load projects and chats — still retrying.">
          {hydrateError && (
            <p className="max-w-[440px] text-center text-xs text-faint">{hydrateError}</p>
          )}
          <div className="flex items-center gap-2">
            <Button variant="primary" leftIcon={<RotateCw />} onClick={() => void hydrateUntilLanded()}>
              Retry now
            </Button>
            <Button onClick={() => useConnection.getState().skipHydrateWait()}>Continue anyway</Button>
          </div>
        </BootScreen>
      ) : !shellReady ? (
        <BootScreen caption="Loading projects and chats…" />
      ) : (
      <>
      {/* Renders nothing. It is how the shell's entrance learns the shell is in
          the document, and it sits in THIS branch because this branch is the
          shell — see stores/shellEntrance.ts for the two routes it arrives by. */}
      <ShellEntranceMark />
      {/* `100dvh`, not `100vh`. On mobile Safari `vh` is pinned to the LARGEST
          viewport (URL bar retracted), so a `h-screen` app column is taller than
          the window whenever the bar is showing — and since this column is
          `overflow-hidden` with the composer at its bottom, the difference isn't
          a scroll, it's the composer being cut off the bottom of the screen.
          `dvh` tracks the live viewport.

          …but only the URL bar. A soft keyboard shrinks the VISUAL viewport
          and leaves the layout viewport (and therefore `dvh`) alone, so the
          bottom of this column would sit behind the keyboard. `--dp-kb` is how
          much the keyboard is covering; padding it off the column shrinks the
          whole shell to what you can actually see, which puts the composer
          directly on top of the keyboard instead of stranding it mid-screen.
          It is 0px whenever no keyboard is up, so desktop is untouched.

          …and it is JUST `100dvh`. This used to be `var(--dp-vh, 100dvh)`,
          where `--dp-vh` was the tallest the window had ever been — an attempt
          to out-guess the iOS standalone bug that shrinks the window by ~59px
          on first keyboard open and never restores it. It cannot work, in
          either direction. On iOS, paint is clipped to the layout viewport, so
          a shell pinned past it isn't taller, it's cut off — the bottom nav's
          labels landed in a band the device never draws. And an installed
          DESKTOP window is `standalone` too: drag its bottom edge up and the
          width never changes, so the remembered maximum never resets and the
          shell stayed pinned at a height the window no longer had, cutting off
          everything below the fold until you happened to resize sideways.
          The shell follows the window. See docs/ios-pwa-viewport-findings.md. */}
      {/* `fixed`, not in flow. `overflow: hidden` on html/body does not stop iOS
          touch-panning a document that overflows, and this box used to overflow
          it — you could drag the whole app up and down, which slid the bottom
          nav around and let Safari's URL bar collapse and expand under you. It
          no longer overflows, but `fixed` is still what guarantees that: a fixed
          box contributes no scrollable overflow at all, whatever its height, so
          there is nothing to pan even if this is mis-sized again.
          `inset-x-0` rather than `w-screen` for the same reason horizontally —
          `100vw` includes a scrollbar the shell doesn't have. */}
      <div
        // Measured by `stores/viewport` so the readout can report where this
        // box's bottom edge actually LANDS rather than what it was asked for.
        data-cm-shell=""
        data-popover-layer-root
        className="fixed inset-x-0 top-0 flex flex-col overflow-hidden bg-app text-primary antialiased"
        style={{ height: "100dvh", paddingBottom: "var(--dp-kb, 0px)" }}
      >
      <TopBar />
      {/* `relative` so the two side drawers can be `absolute` to THIS box rather
          than the viewport — they slide in below the top bar, not over it. It
          adds no layout of its own, so `lg` is untouched. */}
      {/* No bottom-nav reservation here: the bar is a flex SIBLING of this row
          rather than a `fixed` overlay, so the row already stops where the bar
          starts. A reservation plus a `fixed bottom: 0` bar was two independent
          guesses at the same edge — and they disagreed by whatever the layout
          viewport and the dynamic viewport differed by, which is the dead band
          that used to show up between the composer and the bar. */}
      {/* `data-cm-surface` is the one box the navigation slide travels — see
          `lib/viewSlide` and the `::view-transition-*` rules in index.css. The
          BOX, not its contents: home can list hundreds of chat rows, and a
          staggered row entrance would look cheap and animate hundreds of
          elements to say one thing. */}
      <div data-cm-surface="" className="relative flex min-h-0 flex-1">
        {!fullWindow && (
          <Drawer
            open={leftOpen}
            enabled={mode === "sm"}
            onClose={() => setLeftOpen(false)}
            side="left"
            swipeId="picker"
            position="absolute"
            label="Chats and projects"
            // FULL WIDTH at `sm`, where this is the only mode it renders in at
            // all. It used to be an 86vw sheet with a sliver of transcript and
            // scrim showing down its right-hand side, which cost the list ~54px
            // of the narrowest screen in the app for a peek at a surface you
            // left — and chat titles are the one thing in this rail that is
            // always too long. It is still a row INSIDE the shell, not over it:
            // the top bar is above and the bottom nav below, so the Chats slot
            // (now "close-picker") stays on screen as the way out, which matters
            // more now that the scrim behind it is unreachable.
            className="w-full dp-safe-x"
          >
            {/* Region-scoped so a sidebar that throws costs you the sidebar,
                not the window. Keyed on the project: switching project is the
                cheapest way out of a row this list can't render. */}
            <RegionErrorBoundary scope="sidebar" resetKey={activeProjectId}>
              <Sidebar />
            </RegionErrorBoundary>
          </Drawer>
        )}
        {/* `data-shell-piece` here and on the columns around it is what the boot
            entrance addresses - see SHELL ENTRANCE in index.css. It names a BOX
            the choreography moves as one; nothing reads it otherwise. */}
        <main data-shell-piece="main" className="flex min-w-0 flex-1">
          {/* The main area is where the reported blank screen came from: hydrate
              auto-opens the remembered project's most recent chat a beat after
              the sidebar fills, so a transcript this build can't render used to
              take the whole app down. Keyed on view + chat so navigating away
              from the thing that threw clears it without a reload. */}
          <RegionErrorBoundary scope={`main:${view}`} resetKey={`${view}:${chat?.id ?? ""}`}>
          {view === "home" ? (
            <HomeView />
          ) : view === "new-project" ? (
            <NewProjectView />
          ) : view === "memory" ? (
            <MemoryView />
          ) : view === "git" ? (
            <GitView />
          ) : view === "ci" ? (
            <CiView />
          ) : view === "files" ? (
            <FilesView />
          ) : view === "metrics" ? (
            <MetricsView />
          ) : view === "project-home" ? (
            // Keyed: nothing on it, the scroll position included, is about another project.
            <ProjectHomeView key={activeProjectId} />
          ) : view === "workspace" ? (
            <WorkspaceView />
          ) : view === "mcp" ? (
            <McpCatalogView />
          ) : view === "project-settings" ? (
            <ProjectSettingsView />
          ) : view === "app-settings" ? (
            <AppSettingsView />
          ) : isPluginView(view) ? (
            <PluginPage view={view} />
          ) : chat ? (
            <>
              {/* The transcript and the artifact pane share this box, which is
                  `relative` so an expanded (or below-`lg`) pane can cover the
                  transcript and ONLY the transcript — not the sidebar, and not
                  the right panel, whose drawer is positioned against the row
                  above and must stay that way. */}
              <div className="relative flex min-w-0 flex-1">
                <ChatView chat={chat} />
                <ArtifactPaneHost chatId={chat.id} />
                <BrowserPaneHost chatId={chat.id} />
              </div>
              {/* Below `lg` the right panel is off-canvas: a 360px sheet over the
                  transcript at `md`, the full main area at `sm`. It stays MOUNTED
                  either way — it holds scroll positions and a live orphan scan,
                  and unmount-on-close throws both away every time you glance at a
                  worktree. */}
              <Drawer
                open={pane !== "chat"}
                enabled={mode !== "lg"}
                onClose={() => setPane("chat")}
                side="right"
                swipeId="pane"
                position="absolute"
                // At `sm` this fills the main area and the bottom nav switches
                // away from it, so it is a PANE, not modal chrome — a scrim you
                // can't see and a focus trap you can't escape would both be
                // furniture.
                modal={mode === "md"}
                label="Ship and run"
                className={cn("dp-safe-x", mode === "sm" ? "w-full" : "w-[360px] max-w-full")}
              >
                {/* Its own boundary: the worktree/PR panel reads `git` and `gh`
                    output, so it has the widest shape surface in the app, and
                    it must not be able to take the transcript with it. */}
                <RegionErrorBoundary scope="right panel" resetKey={chat.id}>
                  <RightPanel chat={chat} />
                </RegionErrorBoundary>
              </Drawer>
            </>
          ) : (
            <NoChat />
          )}
          </RegionErrorBoundary>
        </main>
      </div>
      {/* Outside `<main>`, and outside the `<aside>`s: it switches between all
          three of them, so it can't live inside any one. In FLOW as the column's
          last row, so the space it occupies and the space it's given are the
          same measurement rather than two that can drift apart. */}
      <BottomNav chat={chat ?? null} />
      {/* Overlays. Every one of these is open/closed by a single field in the
          view store (see stores/view.ts) rather than by the three bespoke
          window-event buses and two stray useStates this used to take. */}
      <CodeViewerHost />
      {/* `AgentRunHost`, `FilePickerHost` and `Toasts` are NOT here — they are
          mounted above the first-run branch, because the setup wizard replaces
          this whole subtree and needs all three. The file dialog in particular
          is the browser's missing one, and `pickPath()` has to work from
          anywhere without each call site rendering its own modal. */}
      <ProcessesOverlay />
      <ManageConfigDialog />
      <ViewportDebug />
      {/* An update also stops the server, and "Dispatch has stopped, start it
          from the Start menu" is both wrong and unhelpful halfway through one.
          ShutdownScreen stands down on its own while an update is in flight
          (see its guard) rather than being out-stacked by a screen that now
          lives outside this tree entirely. */}
      <ShutdownScreen />
      <RestartingScreen />
      </div>
      </>
      )}
    </AuthGate>
    </>
  );
}
