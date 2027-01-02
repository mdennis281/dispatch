/**
 * The layout in force, and the groups it comes to.
 *
 * The sidebar and the phone's More sheet both draw from here. The command palette does
 * not: it lists every control, which is what keeps a hidden one reachable.
 *
 * Both layouts are in the stores before the splash lifts: the project's on its row, the
 * app's fetched with the first batch (stores/hydrate.ts). Reading the project's from
 * the loaded config instead would show the app's layout first, on every switch.
 */
import { useMemo } from "react";
import { drawSidebarGroups, hasHomePage, isGlobalProject, landsOnHome, type DrawnSidebarGroup, type SidebarLayout } from "@dispatch/shared";
import { useProjects } from "../stores/projects.js";
import { useSettings } from "../stores/settings.js";
import { useControls, type ControlDef } from "./controls.js";

type Projects = ReturnType<typeof useProjects.getState>;

/** The active project's own layout. The global project has no config to keep one in. */
const ownLayout = (s: Projects): SidebarLayout | undefined =>
  isGlobalProject(s.activeProjectId) ? undefined : s.projects.find((p) => p.id === s.activeProjectId)?.sidebar;

/** The active project's layout or else the app's; undefined for the built-in one. */
export function useSidebarLayout(): SidebarLayout | undefined {
  const own = useProjects(ownLayout);
  const app = useSettings((s) => s.app.sidebar);
  return own ?? app;
}

/** {@link useSidebarLayout}, outside React. */
export const sidebarLayout = (): SidebarLayout | undefined =>
  ownLayout(useProjects.getState()) ?? useSettings.getState().app.sidebar;

/** Whether the active project has a Home page. The global one has no code to give an overview of. */
export function useHasProjectHome(): boolean {
  const layout = useSidebarLayout();
  const project = useProjects((s) => s.activeProjectId);
  return project !== null && !isGlobalProject(project) && hasHomePage(layout);
}

/** Whether switching to the active project opens its Home page. */
export function opensProjectHome(): boolean {
  const project = useProjects.getState().activeProjectId;
  return project !== null && !isGlobalProject(project) && landsOnHome(sidebarLayout());
}

/** The active project's groups, in order, without the ones that have nothing to draw. */
export function useDrawnGroups(): DrawnSidebarGroup<ControlDef>[] {
  const layout = useSidebarLayout();
  const controls = useControls();
  const hasRepo = useProjects((s) => !isGlobalProject(s.activeProjectId));
  return useMemo(() => drawSidebarGroups(layout, controls, hasRepo), [layout, controls, hasRepo]);
}
