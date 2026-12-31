/**
 * Which of the sidebar's groups is open.
 *
 * Exactly one is, so this is one id and not a set. The last one opened is remembered
 * per device: where you left the sidebar is a fact about this screen, not the account.
 *
 * A layout can name the group to start on instead (lib/sidebarLayout.ts). That applies
 * on load and on switching project, until somebody opens a group, so what was opened
 * since is kept apart from what was opened last.
 */
import { create } from "zustand";
import { CHATS_GROUP } from "@dispatch/shared";
import { localStore } from "../lib/localStore.js";
import { useProjects } from "./projects.js";

const KEY = "dispatch:sidebar-group";

function load(): string {
  try {
    return localStore()?.getItem(KEY) || CHATS_GROUP;
  } catch {
    return CHATS_GROUP;
  }
}

interface OpenGroup {
  /** The last one opened, on this device. */
  open: string;
  /** The one opened since this project was switched to. */
  opened: string | null;
}

interface SidebarGroupsStore extends OpenGroup {
  openGroup: (group: string) => void;
}

export const useSidebarGroups = create<SidebarGroupsStore>((set) => ({
  open: load(),
  opened: null,
  openGroup: (group) => {
    set({ open: group, opened: group });
    try {
      localStore()?.setItem(KEY, group);
    } catch {
      /* quota / private mode */
    }
  },
}));

// Here and not in an effect: the store changes before anything is drawn for the new
// project, so its first frame already has the right group open.
useProjects.subscribe((now, before) => {
  if (now.activeProjectId !== before.activeProjectId) useSidebarGroups.setState({ opened: null });
});

/**
 * The group to draw open, given the ones that are drawn and the layout's choice.
 *
 * The global project has no Apps, and a group can belong to one project's layout.
 * Somebody who left such a group open sees Chats where it is missing, and that group
 * again where it is not, so what was remembered is not overwritten.
 */
export function shownGroup(
  { open, opened }: OpenGroup,
  available: readonly { id: string }[],
  defaultOpen?: string,
): string {
  const wanted = opened ?? defaultOpen ?? open;
  return available.some((g) => g.id === wanted) ? wanted : CHATS_GROUP;
}
