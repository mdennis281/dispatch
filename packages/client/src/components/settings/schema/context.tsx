/**
 * What a setting's hooks read: the server draft (a store), and the page-level
 * data the settings view fetches once — providers, model catalogs, the server's
 * own defaults.
 *
 * The data is a React context rather than props because a setting is rendered
 * by a generic row, from either its section or a search result, and neither of
 * those should have to know which settings need a model catalog.
 */
import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { HarnessKind, ModelOption } from "@dispatch/shared";
import type { AppSettings, AppSettingsDefaults, HarnessInfo } from "../../../lib/api.js";
import { useAppSettingsDraft } from "../../../stores/settingsDraft.js";
import { useSubscriptions } from "../../../stores/subscriptions.js";
import { useTerminals } from "../../../stores/terminals.js";
import type { SettingsEnv } from "./types.js";

export interface SettingsData {
  /** Installed providers — drives the "not installed" hint and the effort list. */
  harnesses: HarnessInfo[];
  /** Model catalog per provider, filled in as each request lands. */
  catalogs: Partial<Record<HarnessKind, ModelOption[]>>;
  /** What a cleared optional field falls back to on this server. `null` until the
   *  request lands — a setting must render something honest in the meantime. */
  serverDefaults: AppSettingsDefaults | null;
  /** The harness list has answered (so "not registered" means it, not "not yet"). */
  harnessesLoaded: boolean;
}

const EMPTY: SettingsData = { harnesses: [], catalogs: {}, serverDefaults: null, harnessesLoaded: false };
const Ctx = createContext<SettingsData>(EMPTY);

export function SettingsDataProvider({ value, children }: { value: SettingsData; children: ReactNode }) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useSettingsData = (): SettingsData => useContext(Ctx);

/**
 * The server draft, for a `useControl` hook. `update` merges against the draft
 * as it is AT CALL TIME, not as it was at render: two edits landing before a
 * re-render (a slider drag, a paste that fires twice) would otherwise each
 * spread the same stale nested object and the second would undo the first.
 */
export function useDraft(): {
  draft: AppSettings;
  update: (fn: (latest: AppSettings) => Partial<AppSettings>) => void;
} | null {
  const draft = useAppSettingsDraft((s) => s.draft);
  if (!draft) return null;
  return {
    draft,
    update: (fn) => {
      const { draft: latest, patch } = useAppSettingsDraft.getState();
      if (latest) patch(fn(latest));
    },
  };
}

/** A draft field that is just a get and a set — the common case, in one line. */
export function useDraftField<T>(
  get: (d: AppSettings) => T,
  set: (v: T, latest: AppSettings) => Partial<AppSettings>,
): { value: T; set: (v: T) => void } | null {
  const d = useDraft();
  if (!d) return null;
  return { value: get(d.draft), set: (v) => d.update((latest) => set(v, latest)) };
}

/** Everything `visible` predicates read — see `SettingsEnv`. */
export function useSettingsEnv(): SettingsEnv {
  const draft = useAppSettingsDraft((s) => s.draft);
  const { harnesses, harnessesLoaded } = useSettingsData();
  const accounts = useSubscriptions((s) => s.list);
  const terminalBackends = useTerminals((s) => s.backends);
  return useMemo(
    () => ({
      draft,
      harnesses,
      providerRegistered: (id: string) => harnessesLoaded && harnesses.some((h) => h.kind === id),
      accounts,
      terminalBackends,
    }),
    [draft, harnesses, harnessesLoaded, accounts, terminalBackends],
  );
}
