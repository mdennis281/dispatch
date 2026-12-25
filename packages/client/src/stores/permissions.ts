/**
 * What Settings → Permissions shows: every mode, and the never-ask list for
 * every chat. A store and not component state because the page is several
 * settings (so the search can land on each) reading the same two things.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { DEFAULT_AUTO_ALLOW_TOOLS, pluginToolQualifiedName, type ModeCatalogEntry } from "@dispatch/shared";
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
  /** `projectId` is the chat's: two projects can each have their own mode of one id. */
  | { kind: "check"; modeId: string; projectId?: string; tool?: string }
  | { kind: "new"; projectId?: string }
  | { kind: "never-ask" }
  | { kind: "mode"; modeId: string; projectId?: string };

interface PermissionsStore {
  modes: ModeCatalogEntry[] | null;
  /** `undefined` = never customised, so the shared defaults apply; `null` = not loaded. */
  appTools: string[] | undefined | null;
  defaultModeId: string | undefined;
  /** Every tool an installed plugin gives agents, by full name. No project's server list has them. */
  pluginTools: string[];
  error: string | null;
  /** A read is on its way: `modes` may be from an earlier visit. */
  loading: boolean;
  focus: PermissionsFocus | null;
  load: () => Promise<void>;
  /** Apply a change to the list as the SERVER has it now; `null` restores the defaults. */
  changeAppTools: (change: ((current: string[]) => string[]) | null) => Promise<void>;
  taken: () => void;
}

/**
 * This page's requests, one at a time. The never-ask list is written whole, so
 * two quick picks that both read it before either wrote kept only the second;
 * and a read that began before a write must not land after it.
 */
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work);
  queue = next.catch(() => {});
  return next;
}
let reading: Promise<void> | null = null;

export const usePermissions = create<PermissionsStore>((set) => ({
  modes: null,
  appTools: null,
  defaultModeId: undefined,
  pluginTools: [],
  error: null,
  loading: false,
  focus: null,
  // Three sections ask for this as they mount, and get one read between them.
  load: () => {
    if (reading) return reading;
    set({ loading: true });
    reading = inTurn(async () => {
      try {
        const [modes, settings, plugins] = await Promise.all([modesApi.catalog(), api.settings.get(), api.plugins.list()]);
        const pluginTools = plugins.flatMap((p) => (p.tools ?? []).map((t) => pluginToolQualifiedName(p.id, t)));
        set({ modes, appTools: settings.autoAllowTools, defaultModeId: settings.defaultModeId, pluginTools, error: null });
      } catch (e) {
        set({ error: e instanceof Error ? e.message : String(e) });
      } finally {
        reading = null;
        set({ loading: false });
      }
    });
    return reading;
  },
  changeAppTools: (change) =>
    inTurn(async () => {
      // Read again first. The permission card's "Always allow" appends to this
      // list from any chat, and the route takes a whole list, so writing the copy
      // this page loaded would drop whatever was allowed since.
      const current = change ? (await api.settings.get()).autoAllowTools ?? [...DEFAULT_AUTO_ALLOW_TOOLS] : [];
      const saved = await api.settings.setAutoAllowTools(change ? change(current) : null);
      set({ appTools: saved.autoAllowTools });
    }),
  taken: () => set({ focus: null }),
}));

/**
 * The store, read again on every visit: an agent or a hand edit may have changed
 * a mode since the last. Each section calls this for itself, because the
 * settings search shows one without the others.
 */
export function usePermissionsData(): PermissionsStore {
  const store = usePermissions();
  const { load } = store;
  useEffect(() => void load(), [load]);
  return store;
}

/** After a mode is written: this page's list, and the one every mode picker reads. */
export const reloadModes = (): Promise<void> =>
  inTurn(async () => {
    const [modes, forPickers] = await Promise.all([modesApi.catalog(), api.modes.list()]);
    usePermissions.setState({ modes });
    useProjects.setState({ modes: forPickers });
  });

/** Open Settings → Permissions, on one mode or on one question. */
export function openPermissions(focus: PermissionsFocus = { kind: "page" }): void {
  usePermissions.setState({ focus });
  // Before the page is drawn, so that it knows the modes it kept are old ones.
  void usePermissions.getState().load();
  // On a phone the chat list, a Ship/Run pane or an overlay covers the page.
  useView.getState().closeOverlay();
  useLayout.getState().setPane("chat");
  dismissLeftDrawer();
  openAppSettings("permissions");
}
