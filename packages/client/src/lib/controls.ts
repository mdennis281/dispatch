/**
 * The controls: every page of a project that a button takes you to.
 *
 * The ONE list. The sidebar, the phone's More sheet and the command palette all
 * read it, because each had its own copy and they had drifted: Workspace was
 * missing from the phone, Memory from the palette, and the More sheet offered
 * Source Control in the global project, which has no repo.
 *
 * Read it with {@link useControls}, never from `BUILTIN` directly: the pages of
 * plugins (plugins/pages.tsx) are in it too, and those arrive after first paint.
 * Refer to a control by `id`, which is what a saved layout holds, and expect an
 * id with no control behind it.
 */
import { useMemo, type ComponentType } from "react";
import { BarChart3, Blocks, Brain, FileCog, FolderGit2, FolderOpen, GitBranch, LayoutDashboard, Workflow } from "lucide-react";
import { HOME_CONTROL, isGlobalProject, type PageDef } from "@dispatch/shared";
import type { KeybindId } from "./keybinds.js";
import { pageControl } from "../plugins/pages.js";
import { useSlots, type Registered } from "../plugins/slots.js";
import { useChats } from "../stores/chats.js";
import { useGitChangeCount } from "../stores/git.js";
import { useProjectMemories } from "../stores/memory.js";
import { useProjects } from "../stores/projects.js";
import { openPage, togglePage, type AppView } from "../stores/view.js";

export interface ControlDef {
  /** Stable, and saved: never rename one. A plugin's is `<pluginId>:<id>`. */
  id: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
  /** What fills the main area. */
  view: AppView;
  /**
   * A hook: the live tally beside the label, or undefined to show none. Drawn by
   * `ControlTally`, one component per control, so that a list which changes length
   * does not change the order of hooks.
   */
  useCount?: () => number | undefined;
  /** The plugin's page this is the control of. Its count and its content are the plugin's code. */
  page?: Registered<PageDef>;
  /** Means nothing without a repo, so the global project does not list it. */
  needsRepo?: boolean;
  palette: {
    subtitle: (projectName: string) => string;
    /** What people type that is in neither the label nor the subtitle. */
    keywords: string;
    keybind?: KeybindId;
  };
}

/** In the order they are drawn. */
const BUILTIN: readonly ControlDef[] = [
  {
    // First: the overview that the others are the detail of, and where a switch lands.
    id: HOME_CONTROL,
    label: "Home",
    icon: LayoutDashboard,
    view: "project-home",
    needsRepo: true,
    palette: {
      subtitle: (project) => `what has been happening in ${project}`,
      keywords: "project home overview dashboard activity changes timeline",
    },
  },
  {
    id: "project-settings",
    label: "Project settings",
    icon: FileCog,
    view: "project-settings",
    palette: {
      subtitle: (project) => `.dispatch/ for ${project}`,
      keywords:
        "config settings Dispatch manifest instructions subapps mcp agents modes memory export import scaffold reload",
      keybind: "settings.project",
    },
  },
  {
    // Worktrees and shells at chat, project and app scope. The right panel's
    // tabs only ever show the chat you are in, which is how a stray worktree or
    // a shell in a closed chat stayed invisible.
    id: "workspace",
    label: "Workspace",
    icon: FolderGit2,
    view: "workspace",
    palette: {
      subtitle: () => "worktrees, terminals and pull requests",
      // PRs have no control of their own: they are a tab in here.
      keywords:
        "prs pr pull request requests github review merge hold tracked workspace worktree worktrees terminal terminals shell shells catalog registry all everything scope orphan unattributed",
    },
  },
  {
    id: "mcp",
    label: "MCP tools",
    icon: Blocks,
    view: "mcp",
    palette: {
      subtitle: (project) => `every MCP endpoint in ${project}`,
      keywords: "mcp tool endpoint schema server manager show visualize catalog",
    },
  },
  {
    id: "memory",
    label: "Memory",
    icon: Brain,
    view: "memory",
    useCount: () => useProjectMemories(useProjects((s) => s.activeProjectId)).length,
    palette: {
      subtitle: (project) => `what agents remember about ${project}`,
      keywords: "memory memories recall remember facts notes knowledge",
    },
  },
  {
    id: "git",
    label: "Source Control",
    icon: GitBranch,
    view: "git",
    needsRepo: true,
    // A clean tree says so by showing nothing.
    useCount: () => useGitChangeCount() || undefined,
    palette: {
      subtitle: () => "changes, history, branches and stashes",
      keywords: "git source control diff commit stage branch branches stash history changes status",
    },
  },
  {
    // Right under Source Control: that is what the checkout holds, this is what
    // happened to it once pushed.
    id: "ci",
    label: "CI/CD",
    icon: Workflow,
    view: "ci",
    needsRepo: true,
    palette: {
      subtitle: () => "workflows, run history, job logs — re-run, cancel, run a workflow",
      keywords:
        "ci cd ci/cd actions github actions workflow workflows runs pipeline build builds checks jobs logs rerun re-run cancel dispatch deploy",
    },
  },
  {
    // The wider lens on the same thing: git shows what CHANGED in the checkout,
    // this shows the disk, including the drives and mounts no repo covers.
    id: "files",
    label: "Files",
    icon: FolderOpen,
    view: "files",
    needsRepo: true,
    palette: {
      subtitle: () => "this machine's drives, mounts, projects and worktrees",
      keywords: "files file browse explorer folder directory disk drive volume mount path finder manager",
    },
  },
  {
    // Last: the only one about what has already happened, across every project.
    id: "metrics",
    label: "Metrics",
    icon: BarChart3,
    view: "metrics",
    palette: {
      subtitle: () => "usage, tokens, limits, runtime, resources and growth",
      keywords: "metrics usage tokens cost limits runtime cpu memory growth stats charts",
    },
  },
];

/** Every control there is, the built-ins first. */
export const allControls = (pages: readonly Registered<PageDef>[]): readonly ControlDef[] => [...BUILTIN, ...pages.map(pageControl)];

/** The ones a project has. The global project has no repo, so it has fewer. */
export function controlsFor(projectId: string | null | undefined, controls: readonly ControlDef[]): readonly ControlDef[] {
  // Left out rather than disabled: nothing would ever make one available there,
  // and a grey row invites a click that explains nothing.
  return isGlobalProject(projectId) ? controls.filter((c) => !c.needsRepo) : controls;
}

/** Every control, whatever the project: what a layout for all of them is made of. */
export function useAllControls(): readonly ControlDef[] {
  const pages = useSlots((s) => s.pages);
  return useMemo(() => allControls(pages), [pages]);
}

/** The active project's controls, in order. */
export function useControls(): readonly ControlDef[] {
  const all = useAllControls();
  const projectId = useProjects((s) => s.activeProjectId);
  return useMemo(() => controlsFor(projectId, all), [projectId, all]);
}

/**
 * What pressing one does: show its page, or go back to the chat from it.
 *
 * With no chat open there is none to go back to, and a project switch leaves you so, on
 * Home. There the page stays, instead of giving way to "no chat selected".
 */
export function pressControl(control: ControlDef): void {
  if (useChats.getState().activeChatId) togglePage(control.view);
  else openPage(control.view);
}
