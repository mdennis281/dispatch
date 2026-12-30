/**
 * Which of the sidebar's groups is open.
 *
 * Exactly one is, so this is one id and not a set. It is remembered per device:
 * where you left the sidebar is a fact about this screen, not the account.
 */
import { create } from "zustand";
import { localStore } from "../lib/localStore.js";

export const SIDEBAR_GROUPS = ["controls", "apps", "chats"] as const;
export type SidebarGroupId = (typeof SIDEBAR_GROUPS)[number];

const KEY = "dispatch:sidebar-group";
const FALLBACK: SidebarGroupId = "chats";

function load(): SidebarGroupId {
  try {
    const raw = localStore()?.getItem(KEY);
    return SIDEBAR_GROUPS.find((g) => g === raw) ?? FALLBACK;
  } catch {
    return FALLBACK;
  }
}

interface SidebarGroupsStore {
  /** The last one opened. What is drawn open is {@link shownGroup}. */
  open: SidebarGroupId;
  openGroup: (group: SidebarGroupId) => void;
}

export const useSidebarGroups = create<SidebarGroupsStore>((set) => ({
  open: load(),
  openGroup: (open) => {
    set({ open });
    try {
      localStore()?.setItem(KEY, open);
    } catch {
      /* quota / private mode */
    }
  },
}));

/**
 * The group to draw open, given the ones this project has.
 *
 * The global project has no Apps. Somebody who left Apps open sees Chats there,
 * and Apps again back in a project that has them, so what was remembered is not
 * overwritten.
 */
export function shownGroup(open: SidebarGroupId, available: readonly SidebarGroupId[]): SidebarGroupId {
  return available.includes(open) ? open : FALLBACK;
}
