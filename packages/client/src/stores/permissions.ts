/**
 * What Settings → Permissions shows: every mode, and the never-ask list for
 * every chat. A store and not component state because the page is several
 * settings (so the search can land on each) reading the same two things.
 */
import { create } from "zustand";
import { DEFAULT_AUTO_ALLOW_TOOLS, type ModeCatalogEntry } from "@dispatch/shared";
import { api } from "../lib/api.js";
import { modesApi } from "../lib/modesApi.js";
import { dismissLeftDrawer, useLayout } from "./layout.js";
import { useProjects } from "./projects.js";
import { openAppSettings, useView } from "./view.js";

/**
 * Where another screen is sending the reader. Taken once, like `logFocus`.
 * `page` points at nothing on it, and is still a focus: on a phone the settings
 * page opens on its index unless something is waiting to be shown.
 */
export type PermissionsFocus =
  | { kind: "page" }
  | { kind: "check"; modeId: string; tool?: string }
  | { kind: "mode"; modeId: string; projectId?: string };

interface PermissionsStore {
  modes: ModeCatalogEntry[] | null;
  /** `undefined` = never customised, so the shared defaults apply; `null` = not loaded. */
  appTools: string[] | undefined | null;
  defaultModeId: string | undefined;
  error: string | null;
  focus: PermissionsFocus | null;
  load: () => Promise<void>;
  /** Apply a change to the list as the SERVER has it now; `null` restores the defaults. */
  changeAppTools: (change: ((current: string[]) => string[]) | null) => Promise<void>;
  taken: () => void;
}

export const usePermissions = create<PermissionsStore>((set) => ({
  modes: null,
  appTools: null,
  defaultModeId: undefined,
  error: null,
  focus: null,
  load: async () => {
    try {
      const [modes, settings] = await Promise.all([modesApi.catalog(), api.settings.get()]);
      set({ modes, appTools: settings.autoAllowTools, defaultModeId: settings.defaultModeId, error: null });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    }
  },
  changeAppTools: async (change) => {
    // Read again first. The permission card's "Always allow" appends to this
    // list from any chat, and the route takes a whole list, so writing the copy
    // this page loaded would drop whatever was allowed since.
    const current = change ? (await api.settings.get()).autoAllowTools ?? [...DEFAULT_AUTO_ALLOW_TOOLS] : [];
    const saved = await api.settings.setAutoAllowTools(change ? change(current) : null);
    set({ appTools: saved.autoAllowTools });
  },
  taken: () => set({ focus: null }),
}));

/** After a mode is written: this page's list, and the one every mode picker reads. */
export async function reloadModes(): Promise<void> {
  const [modes, merged] = await Promise.all([modesApi.catalog(), api.modes.list()]);
  usePermissions.setState({ modes });
  useProjects.setState({ modes: merged });
}

/** Open Settings → Permissions, on one mode or on one question. */
export function openPermissions(focus: PermissionsFocus = { kind: "page" }): void {
  usePermissions.setState({ focus });
  // On a phone the chat list, a Ship/Run pane or an overlay covers the page.
  useView.getState().closeOverlay();
  useLayout.getState().setPane("chat");
  dismissLeftDrawer();
  openAppSettings("permissions");
}
