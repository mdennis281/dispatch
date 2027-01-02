import { create } from "zustand";
import { slideDirection, runViewSlide } from "../lib/viewSlide.js";
import { dismissLeftDrawer, useLayout } from "./layout.js";
import type { ConfigSection } from "@dispatch/shared";

/** The app's primary surface. "home" = the cross-project overview and project
 *  picker; "chat" = the transcript workspace; "memory" = the
 *  top-level, chat-independent memory browser (list+search + viewer); "git" =
 *  the project's Source Control cockpit (changes, history, branches, stashes);
 *  "ci" = the project's CI/CD page (workflows, run history, jobs, logs);
 *  "files" = the filesystem browser (this machine's disks, not just the repo);
 *  "metrics" = the ledger, in two subpages — usage (which agent reached for
 *  which tool, and when) and runtime (where the wall clock went);
 *  "workspace" = every worktree, shell and PR, at chat, project or app scope;
 *  "mcp" = every MCP server and tool the project's agents can call;
 *  "project-home" = the overview of ONE project, where switching to it lands;
 *  "new-project" = the full-window project setup page;
 *  "project-settings" / "app-settings" = the two settings pages.
 *
 *  "home", "new-project" and "app-settings" also hide the SIDEBAR (see
 *  lib/fullWindow). None is scoped to the active project, so a rail of the
 *  current project's chats and apps beside one is noise at best and a misread
 *  at worst ("am I editing that one?"). The homepage carries its own project
 *  grid, which IS the picker, so a sidebar beside it would also be two project
 *  pickers on one screen disagreeing about which project is "active".
 *  Everything else keeps its chrome, project settings included. */
export type BuiltinView =
  | "home"
  | "chat"
  | "memory"
  | "git"
  | "ci"
  | "files"
  | "metrics"
  | "workspace"
  | "mcp"
  | "project-home"
  | "new-project"
  | "project-settings"
  | "app-settings";

/**
 * A page a plugin registered, by its control's id. The prefix is what keeps the
 * union checked: a misspelt built-in is still an error, and what is left after
 * {@link isPluginView} is exactly the built-ins.
 */
export type PluginView = `plugin:${string}`;

export type AppView = BuiltinView | PluginView;

export const pluginView = (controlId: string): PluginView => `plugin:${controlId}`;

export const isPluginView = (view: AppView): view is PluginView => view.startsWith("plugin:");

/**
 * The app-settings subpages.
 *
 * Declared HERE rather than beside the registry that renders them because the
 * selected subpage is navigation state — the command palette addresses it
 * ("Stop Dispatch" lands on `system`), and a store that imported a component
 * file to learn the union would be pointing the wrong way.
 */
export type BuiltinAppSettingsSection =
  | "appearance"
  | "sidebar"
  | "keybinds"
  | "chat"
  | "review"
  | "permissions"
  | "accounts"
  | "context"
  | "agent-context"
  | "authored"
  | "retention"
  | "storage"
  | "notifications"
  | "plugins"
  | "integrations"
  | "ssh-keys"
  | "auth"
  | "updates"
  | "system"
  | "logs";

/**
 * A built-in subpage, or a plugin's (`host.slots.settingsSection`), which is
 * filed under `<pluginId>:<id>` — see plugins/slots. The `string & {}` keeps
 * the literals in completions while admitting ids the type cannot know.
 */
export type AppSettingsSection = BuiltinAppSettingsSection | (string & {});

/**
 * The app's modal surfaces — project-scoped things that sit ON TOP of a view
 * rather than replacing it.
 *
 * These used to be opened three different ways: each of `prs`/`mcp` and the old
 * `config` overlay had its own `*Bus.ts` module firing a bespoke window
 * CustomEvent that the always-mounted overlay listened for, while `agents` and
 * the old `settings` overlay were plain `useState` in whichever component
 * happened to render the trigger. Same class of thing, three mechanisms — so
 * nothing could tell what was open, only one could be addressed by the command
 * palette without special-casing, and closing behaviour was whatever each site
 * remembered to wire.
 *
 * One field, one setter. Opening any overlay closes the previous one, which is
 * also the fix for the old bug where two of these could be stacked on top of
 * each other with no way to tell which Esc would dismiss.
 *
 * `config`, `settings`, `workspace` and `mcp` are no longer in this list: each
 * outgrew a dialog and is now a view (see `AppView` above). `prs` is gone too:
 * the PR roster is a tab of Workspace, so there is one list rather than two that
 * answered the same question differently.
 */
export type AppOverlay = "agents" | "processes";

/**
 * The Metrics view's subpages — the two halves of the ledger.
 *
 * `usage` counts what agents reached for; `runtime` measures where the wall
 * clock went. Navigation state rather than a `useState` in the view, for the
 * same reason `appSection` is: it survives leaving the page, and it is
 * addressable from outside React.
 */
/**
 * Metrics subpages. Usage counts what agents reached for, runtime measures
 * where the wall clock went, resources measures what is resident RIGHT NOW —
 * the only one of the four that is a live reading rather than a ledger — and
 * growth reads the repo's own history out of git rather than anything
 * Dispatch recorded. Prs is how long each merged PR took, stage by stage.
 */
export type MetricsSection =
  | "usage"
  | "tokens"
  | "limits"
  | "runtime"
  | "resources"
  | "growth"
  | "prs";

interface ViewStore {
  view: AppView;
  setView: (view: AppView) => void;
  /** The view app settings was opened over, which is where leaving it goes. */
  settingsReturn: AppView;
  /** Back to it. Nothing to do from any other view. */
  leaveSettings: () => void;
  /**
   * At `sm`, some pages are an index and then one thing from it (app settings,
   * MCP tools); true on the thing. Here rather than in the page because the back
   * swipe has to know which of the two it is unwinding (see `swipeMove`). A page
   * is always entered on its index.
   */
  pageDetail: boolean;
  setPageDetail: (detail: boolean) => void;
  /** Which subpage of the project-settings view is showing. */
  projectSection: ConfigSection;
  setProjectSection: (section: ConfigSection) => void;
  /** Which subpage of the app-settings view is showing. */
  appSection: AppSettingsSection;
  setAppSection: (section: AppSettingsSection) => void;
  /** Which half of the metrics ledger is showing. */
  metricsSection: MetricsSection;
  setMetricsSection: (section: MetricsSection) => void;
  overlay: AppOverlay | null;
  openOverlay: (overlay: AppOverlay) => void;
  closeOverlay: () => void;
}

/** Which top-level surface fills the main area, and which overlay (if any) is
 *  on top of it. Sidebar toggles the view; opening a chat snaps back to "chat".
 *  Kept tiny + separate so it doesn't churn the chat or project stores. */
export const useView = create<ViewStore>((set, get) => ({
  view: "chat",
  // Routed through `runViewSlide` HERE rather than at the call sites because
  // this is the one chokepoint every entry to a full-window view goes through —
  // `goHome`, `leaveHome`, the sidebar's Add project, the command palette and
  // the edge swipe. A slide wired per caller would be a slide the next caller
  // forgets. Crossings that aren't travel (git → files) resolve to `null` and
  // take the plain path, so this costs them nothing.
  setView: (view) => {
    const from = get().view;
    // Recorded here so that every way in leaves a way back, whoever opened it.
    if (view === "app-settings" && from !== view) set({ settingsReturn: from });
    // The phone's chat list and Ship/Run pane stay set under settings so that
    // `leaveSettings` can put you back on them. Anywhere else you go from there
    // is somewhere new, and either would be drawn over it.
    if (from === "app-settings" && from !== view) {
      useLayout.getState().setPane("chat");
      dismissLeftDrawer();
    }
    const dir = slideDirection(from, view);
    const apply = () => set(view === from ? { view } : { view, pageDetail: false });
    if (dir) runViewSlide(dir, apply);
    else apply();
  },
  leaveSettings: () => {
    const { view, settingsReturn } = get();
    if (view === "app-settings") runViewSlide("back", () => set({ view: settingsReturn, pageDetail: false }));
  },
  settingsReturn: "chat",
  pageDetail: false,
  setPageDetail: (pageDetail) => set({ pageDetail }),
  projectSection: "workflow",
  setProjectSection: (projectSection) => set({ projectSection }),
  appSection: "appearance",
  setAppSection: (appSection) => set({ appSection }),
  metricsSection: "usage",
  setMetricsSection: (metricsSection) => set({ metricsSection }),
  overlay: null,
  openOverlay: (overlay) => set({ overlay }),
  closeOverlay: () => set({ overlay: null }),
}));

/**
 * Everything an overlay component needs, in the shape `<Modal>` already takes:
 * `const { open, close } = useOverlay("processes")`.
 *
 * Subscribing to the BOOLEAN rather than to `overlay` itself is the point — an
 * overlay re-renders when it opens or closes, not every time some other one does.
 */
export function useOverlay(id: AppOverlay): { open: boolean; close: () => void } {
  const open = useView((s) => s.overlay === id);
  const close = useView((s) => s.closeOverlay);
  return { open, close };
}

/** Open an overlay from outside React (command palette handlers, callbacks). */
export function openOverlay(overlay: AppOverlay): void {
  useView.getState().openOverlay(overlay);
}

/** Switch the main surface from outside React. */
export function setView(view: AppView): void {
  useView.getState().setView(view);
}

/**
 * Show a page from anywhere, clear of what a phone draws over the main area: the
 * chat list, the Ship/Run pane and the More sheet. Without that a tap that opens
 * a page underneath one looks like a tap that did nothing.
 */
export function openPage(view: AppView): void {
  setView(view);
  const layout = useLayout.getState();
  layout.setPane("chat");
  layout.setMoreOpen(false);
  dismissLeftDrawer();
}

/**
 * {@link openPage}, or back to the chat when it is the page you are on. A phone's
 * chat list covers the page without leaving it, so there the press uncovers it.
 */
export function togglePage(view: AppView): void {
  const { mode, leftOpen } = useLayout.getState();
  const covered = mode === "sm" && leftOpen;
  openPage(useView.getState().view === view && !covered ? "chat" : view);
}

/**
 * A page that is about to stop existing: go back to the chat if it is on screen,
 * and do not let closing the app settings return to it.
 */
export function forgetPage(page: PluginView): void {
  const { view, settingsReturn } = useView.getState();
  if (settingsReturn === page) useView.setState({ settingsReturn: "chat" });
  if (view === page) setView("chat");
}

/**
 * Open a settings page, optionally on a named subpage.
 *
 * Both pages remember which subpage you were last on, so omitting the argument
 * puts you back where you left — but a caller that MEANS a particular one (the
 * palette's "Stop Dispatch", a deep link) says so and wins.
 */
export function openProjectSettings(section?: ConfigSection): void {
  if (section) useView.setState({ projectSection: section });
  openPage("project-settings");
}

export function openAppSettings(section?: AppSettingsSection): void {
  if (section) useView.setState({ appSection: section });
  setView("app-settings");
}

/** Back to whatever app settings was opened over. Nothing to do anywhere else. */
export function leaveAppSettings(): void {
  useView.getState().leaveSettings();
}

/** What the gear does: open, or leave if that is where you are. */
export function toggleAppSettings(): void {
  if (useView.getState().view === "app-settings") leaveAppSettings();
  else openAppSettings();
}
