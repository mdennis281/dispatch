import { create } from "zustand";
import type { SshKeyPluginOption, SshKeysListing } from "@dispatch/shared";
import { api } from "../lib/api.js";

type Listing = SshKeysListing & { chatTitles: Record<string, string>; plugins?: SshKeyPluginOption[] };

interface SshKeysStore {
  listing: Listing | null;
  error: string | null;
  /** True once Settings → SSH keys has asked — the WS nudge only refreshes a list someone is looking at. */
  loaded: boolean;
  load: () => Promise<void>;
}

/**
 * Settings → SSH keys. A store rather than component state because the list
 * changes from OUTSIDE the page: an agent's grant card approved in a chat, or
 * the other instance revoking one. `ssh-keys-changed` (stores/serverEvents.ts) calls
 * `load` again so the page is never showing a grant that no longer exists.
 */
export const useSshKeys = create<SshKeysStore>((set) => ({
  listing: null,
  error: null,
  loaded: false,
  load: async () => {
    set({ loaded: true });
    try {
      set({ listing: await api.sshKeys.list(), error: null });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    }
  },
}));
