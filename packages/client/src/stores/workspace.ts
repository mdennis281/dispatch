/**
 * The Workspace catalog's own state: which kind of resource is showing, how wide
 * to look, how it's ordered, which narrowings are on — plus the app-wide lists
 * that only this view asks for.
 *
 * Deliberately separate from `stores/terminals` and `stores/panels`, which hold
 * the ACTIVE CHAT's live data and are fed by the WS event stream. This view asks
 * a wider question ("every shell on this machine", "whose worktree is that?")
 * whose answer no chat-scoped store has, and asking it should cost a fetch when
 * the page is shown rather than a standing subscription to everything.
 *
 * The filter fields are `RegistryQuery`'s, because the server filters with the
 * same shape: what the controls here describe is exactly what the API is asked,
 * so the visual filter and the programmatic one cannot drift. That is why the
 * sort and the facet toggles are SENT rather than applied to the rows in hand —
 * `unmerged` isn't answerable in the browser at all (it needs git and the PR
 * records), and a client-side copy of the ones that are would be the second
 * implementation this design exists to avoid.
 */
import { create } from "zustand";
import type {
  RegistryQuery,
  RegistryScope,
  RegistrySort,
  TerminalInfo,
  WorktreeInfo,
} from "@dispatch/shared";
import { api } from "../lib/api.js";
import { loadAllPrs, usePrs } from "./prs.js";
import { openPage } from "./view.js";

/** Which catalog is on screen. */
export type WorkspaceKind = "worktrees" | "terminals" | "prs";

/**
 * The narrowings the page offers, by the `RegistryQuery` field each drives.
 * Two per tab: the question that tab exists to answer, and the noise it
 * accumulates.
 */
export interface WorkspaceFilters {
  /** Terminals: running a command or holding a background one. */
  active: boolean;
  /** Terminals: hide rows whose process is gone (sends `archived: false`). */
  hideArchived: boolean;
  /** Worktrees: still holding work that isn't on the trunk. */
  unmerged: boolean;
  /** Worktrees: no owning chat. */
  unattributed: boolean;
}

const NO_FILTERS: WorkspaceFilters = {
  active: false,
  hideArchived: false,
  unmerged: false,
  unattributed: false,
};

const STORAGE_KEY = "dispatch:workspace.view";

/**
 * Raised when a saved field stops meaning what somebody chose. The scope used to
 * default to "chat" and every save writes every field, so an older save says
 * "chat" whether or not anybody picked it. That one value is not carried over.
 */
const SAVED_VERSION = 2;

interface Persisted {
  kind: WorkspaceKind;
  scope: RegistryScope;
  sort: RegistrySort;
  filters: WorkspaceFilters;
}

const SORTS: RegistrySort[] = ["recent", "created", "name"];

/** Last view, so coming back to the page resumes where you left it. */
function loadPersisted(): Persisted {
  const fallback: Persisted = {
    kind: "worktrees",
    // Not "chat": the page is opened to see past the chat you are in, and most
    // chats have no PR, which made the PRs tab look broken.
    scope: "project",
    sort: "recent",
    filters: NO_FILTERS,
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<Persisted> & { v?: number };
    const kind = parsed.kind;
    const scope = parsed.scope;
    const sort = parsed.sort;
    return {
      kind: kind === "terminals" || kind === "prs" ? kind : "worktrees",
      scope:
        scope === "all" || (scope === "chat" && parsed.v === SAVED_VERSION) ? scope : "project",
      sort: sort && SORTS.includes(sort) ? sort : "recent",
      // Key-by-key, never a spread of whatever was in storage: a stale build's
      // filter names would otherwise ride along as junk in the query string and
      // come back as a 400 from a server that validates what it's sent.
      filters: {
        active: parsed.filters?.active === true,
        hideArchived: parsed.filters?.hideArchived === true,
        unmerged: parsed.filters?.unmerged === true,
        unattributed: parsed.filters?.unattributed === true,
      },
    };
  } catch {
    /* a corrupt/blocked localStorage is not worth failing the page over */
    return fallback;
  }
}

interface WorkspaceStore {
  kind: WorkspaceKind;
  scope: RegistryScope;
  sort: RegistrySort;
  filters: WorkspaceFilters;
  q: string;
  worktrees: WorktreeInfo[];
  terminals: TerminalInfo[];
  loading: boolean;
  killing: boolean;
  error?: string;
  setKind: (kind: WorkspaceKind) => void;
  setScope: (scope: RegistryScope) => void;
  setSort: (sort: RegistrySort) => void;
  toggleFilter: (key: keyof WorkspaceFilters) => void;
  setQ: (q: string) => void;
  /**
   * Fetch the current kind for the given ids. Safe to call repeatedly. `again` is a
   * person asking for a fresh read, which reads the PRs too when all of them are here.
   */
  load: (ids: { projectId?: string; chatId?: string }, opts?: { again?: boolean }) => Promise<void>;
  /**
   * Close every live shell the CURRENT question selects, then refetch. Returns
   * how many went, so the caller can say so.
   */
  killAll: (ids: { projectId?: string; chatId?: string }) => Promise<number>;
}

type Ids = { projectId?: string; chatId?: string };

/** Whose rows the store holds: a project's, a chat's, or everybody's. */
let owner: string | undefined;
/** What the page last asked about, for a reload that outlives a project switch. */
let showing: Ids | undefined;

export const useWorkspace = create<WorkspaceStore>((set, get) => ({
  ...loadPersisted(),
  q: "",
  worktrees: [],
  terminals: [],
  loading: false,
  killing: false,
  setKind: (kind) => {
    set({ kind });
    persist(get());
  },
  setScope: (scope) => {
    set({ scope });
    persist(get());
  },
  setSort: (sort) => {
    set({ sort });
    persist(get());
  },
  toggleFilter: (key) => {
    set((s) => ({ filters: { ...s.filters, [key]: !s.filters[key] } }));
    persist(get());
  },
  setQ: (q) => set({ q }),

  load: async ({ projectId, chatId }, { again = false } = {}) => {
    const { kind, scope } = get();
    const mine = scope === "all" ? "all" : `${scope}:${scope === "chat" ? chatId : projectId}`;
    // The project can be switched with the page up. The last one's rows must not
    // stand under the new one's name, now or when a slow answer comes in late.
    // Before the PRs' early return: the other two tabs show their counts there.
    if (owner !== mine) set({ worktrees: [], terminals: [] });
    owner = mine;
    showing = { projectId, chatId };
    // They arrive over the socket from here on, and are 3.6 MB to read again.
    if (kind === "prs" && usePrs.getState().complete && !again) {
      set({ loading: false, error: undefined });
      return;
    }
    const query = buildQuery(get(), { projectId, chatId });
    set({ loading: true, error: undefined });
    try {
      if (kind === "worktrees") {
        const worktrees = await api.worktrees.list(query);
        if (owner === mine) set({ worktrees, loading: false });
      } else if (kind === "prs") {
        // PRs live in their own STANDING store, fed by `pr-record-update`, so the
        // tab renders from what is there and this adds what a connect left out.
        // Deliberately unscoped: the store holds every tracked PR and the view narrows.
        await loadAllPrs();
        if (owner === mine) set({ loading: false });
      } else {
        const terminals = await api.terminals.list(query);
        if (owner === mine) set({ terminals, loading: false });
      }
    } catch (err) {
      if (owner !== mine) return;
      set({
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },

  killAll: async (ids) => {
    set({ killing: true, error: undefined });
    try {
      // The same question the list is showing — scope, facets AND the text box.
      // `q` is the one the fetch deliberately leaves out (it filters the rows in
      // hand, so typing costs no requests), which means the visible list can be
      // narrower than the fetched one. The button's count comes off the VISIBLE
      // rows, so a kill without `q` would stop shells the human filtered away
      // and had no idea were selected.
      //
      // Safe to send: the server matches `q` over name/cwd/lastCommand, exactly
      // the fields the view filters on.
      const { killed } = await api.terminals.killAll(buildQuery(get(), ids, { withText: true }));
      set({ killing: false });
      // Not `ids`: the project can be switched while the kill runs, and those
      // would put the old one's shells back under the new one's name.
      await get().load(showing ?? ids);
      return killed;
    } catch (err) {
      set({
        killing: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  },
}));

/**
 * Open the Workspace page on a specific catalog — how the chat header's PR and
 * worktree badges get there. There is one PR list, and it is a tab of the one
 * place long-lived resources are listed.
 */
export function openWorkspace(kind: WorkspaceKind): void {
  useWorkspace.getState().setKind(kind);
  openPage("workspace");
}

/**
 * The current view AS a `RegistryQuery`.
 *
 * Only the facets that belong to the visible tab go in: asking the terminals
 * catalog for `unmerged` selects nothing at all (the server refuses to answer a
 * facet it has no accessor for rather than silently dropping it), so leaking a
 * worktree toggle into a terminals query would empty the list.
 *
 * `q` stays out of the FETCH deliberately — it's applied to the rows already in
 * hand, so typing in the box costs no requests. `withText` puts it back for the
 * callers that must act on exactly what is visible rather than on what was
 * fetched; see `killAll`.
 */
function buildQuery(
  s: Pick<WorkspaceStore, "kind" | "scope" | "sort" | "filters" | "q">,
  ids: { projectId?: string; chatId?: string },
  opts: { withText?: boolean } = {},
): Partial<RegistryQuery> {
  const query: Partial<RegistryQuery> = {
    scope: s.scope,
    projectId: ids.projectId,
    chatId: ids.chatId,
    sort: s.sort,
  };
  if (opts.withText && s.q.trim()) query.q = s.q.trim();
  if (s.kind === "terminals") {
    if (s.filters.active) query.active = true;
    if (s.filters.hideArchived) query.archived = false;
  } else {
    if (s.filters.unmerged) query.unmerged = true;
    if (s.filters.unattributed) query.unattributed = true;
  }
  return query;
}

function persist(s: Persisted): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ v: SAVED_VERSION, kind: s.kind, scope: s.scope, sort: s.sort, filters: s.filters }),
    );
  } catch {
    /* best-effort */
  }
}
