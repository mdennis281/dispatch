/**
 * Unsaved settings edits, held OUTSIDE the components that render them.
 *
 * This is the one thing that had to change when settings stopped being modals.
 * A modal is a place you are trapped in until you answer, so a draft in local
 * state and a "you have unsaved changes" confirmation on close was enough. A
 * page isn't: the sidebar, the bottom nav and every chat row are one tap away
 * at all times, and there is no single exit to intercept. Local state would mean
 * a half-typed webhook URL disappears because you glanced at a chat.
 *
 * So the drafts live here and survive navigation. Leaving a settings page with
 * unsaved edits is now non-destructive — the section rail still carries its
 * warn dot and the save bar is still there when you come back — which is a
 * better answer than the confirmation dialog it replaces, because it doesn't
 * make you decide anything at the moment you were trying to do something else.
 */
import { create } from "zustand";
import type {
  Effort,
  HarnessKind,
  ProjectAgentContext,
  ProjectRetention,
  ShellTranscriptFilter,
  SidebarLayout,
  WorkflowConfig,
} from "@dispatch/shared";
import type { AppSettings, ProjectDefaultsPatch } from "../lib/api.js";

/* ---------------------------------------------------------------- app */

interface AppDraftStore {
  /** What the server last told us. `null` until the page has loaded once. */
  saved: AppSettings | null;
  /** The edited copy. Also `null` before the first load. */
  draft: AppSettings | null;
  /** Seed both from a server response — the page only calls this when `draft`
   *  is null, so a load can never clobber edits in progress. */
  hydrate: (settings: AppSettings) => void;
  patch: (p: Partial<AppSettings>) => void;
  /** Replace wholesale (the nested `patch*` helpers build their own object). */
  set: (draft: AppSettings) => void;
  /** Throw the edits away, keeping the loaded baseline. */
  discard: () => void;
  /** After a successful PUT: the response becomes the new baseline. */
  commit: (settings: AppSettings) => void;
}

export const useAppSettingsDraft = create<AppDraftStore>((set) => ({
  saved: null,
  draft: null,
  hydrate: (settings) => set({ saved: settings, draft: settings }),
  patch: (p) => set((s) => (s.draft ? { draft: { ...s.draft, ...p } } : s)),
  set: (draft) => set({ draft }),
  discard: () => set((s) => ({ draft: s.saved })),
  commit: (settings) => set({ saved: settings, draft: settings }),
}));

interface AppDraftPair {
  saved: AppSettings | null;
  draft: AppSettings | null;
}

/** Each provider's chat defaults with one key dropped — the Chat dot must not
 *  light for a reviewer pin that is edited (and flagged) under Review. */
function harnessDefaultsWithout(s: AppSettings, key: "reviewer") {
  return Object.fromEntries(
    Object.entries(s.harness?.defaults ?? {}).flatMap(([kind, d]) => {
      const { [key]: _drop, ...rest } = d ?? {};
      // A provider whose ONLY default was the dropped key is not a Chat edit:
      // `{}` against an absent entry would light the dot for a reviewer pin.
      return Object.keys(rest).length ? [[kind, rest]] : [];
    }),
  );
}

/** Each provider's reviewer pin, keyed by provider. */
function reviewerPins(s: AppSettings) {
  return Object.fromEntries(
    Object.entries(s.harness?.defaults ?? {}).map(([kind, d]) => [kind, d?.reviewer]),
  );
}

/**
 * Which slice of the settings object each editable section owns.
 *
 * This exists so the rail's warn dot can point at the section you actually
 * edited. Comparing the whole object per section would light up all four the
 * moment any one of them changed, which tells you there are unsaved edits
 * somewhere — the thing the save bar already says — while implying it about
 * three sections that are untouched.
 *
 * `harness` is deliberately split three ways: the model/effort defaults are a
 * Chat decision, each provider's `reviewer` pin inside those same defaults is a
 * Review & shipping one, and the token limits are a Sessions (`context`) one —
 * even though the server stores all of them under one key.
 */
const SECTION_SLICE: Record<
  | "sidebar"
  | "chat"
  | "review"
  | "context"
  | "agent-context"
  | "retention"
  | "storage"
  | "notifications"
  | "plugins",
  (s: AppSettings) => unknown
> = {
  // The pane never edits the draft (its routes are targeted patches), so this
  // can only light up if something else moved the key — which is exactly the
  // case worth a dot: it means a save from here would be about to delete it.
  plugins: (s) => s.plugins,
  sidebar: (s) => s.sidebar,
  chat: (s) => [
    s.defaultModeId,
    s.globalChatModeId,
    s.showInjectedContext,
    s.shellFilter,
    s.terminalLocations,
    s.spawnChat,
    s.harness?.defaultHarness,
    harnessDefaultsWithout(s, "reviewer"),
  ],
  review: (s) => [
    s.reviewAgent,
    reviewerPins(s),
    s.worktreeCleanup,
    s.issueWatcher,
    s.projectConfigLocation,
  ],
  context: (s) => [
    s.autoCompact,
    s.harness?.contextLimits,
    s.maxActiveSessions,
    s.reviewersSkipCap,
    s.uncappedProjects,
    s.idleSessionMinutes,
  ],
  "agent-context": (s) => s.agentContext,
  // One server block, two panes: the cache budgets are edited under Browser
  // storage, beside the meter they bound, so their dot belongs there.
  retention: (s) => {
    const { artifactCacheMb: _c, artifactPreloadMb: _p, ...rest } = s.retention ?? {};
    return rest;
  },
  storage: (s) => [s.retention?.artifactCacheMb, s.retention?.artifactPreloadMb],
  notifications: (s) => s.webhook,
};

/** The sections with unsaved edits. Empty when nothing has changed. */
export function dirtyAppSections(s: AppDraftPair): Set<string> {
  const out = new Set<string>();
  const { saved, draft } = s;
  if (!saved || !draft) return out;
  for (const [id, slice] of Object.entries(SECTION_SLICE)) {
    if (JSON.stringify(slice(saved)) !== JSON.stringify(slice(draft))) out.add(id);
  }
  return out;
}

/**
 * Whether ANYTHING is unsaved — what the save bar keys off.
 *
 * Deliberately a whole-object comparison rather than the union of the slices
 * above: a field added to `AppSettings` and not yet routed to a section would
 * otherwise be editable, unsaved, and invisible. This way the worst case is a
 * save bar with no dot beside it, not an edit you can't save.
 *
 * Both sides go through the same normalizer on load, so this is an honest
 * comparison rather than "did any control render its effective value".
 */
export function appSettingsDirty(s: AppDraftPair): boolean {
  if (!s.saved || !s.draft) return false;
  return JSON.stringify(s.saved) !== JSON.stringify(s.draft);
}

/* ------------------------------------------------------------ project */

/**
 * The project LAYER of the chat-posture settings, as the pane edits it: one
 * key per manifest `defaults.*` key plus `spawnChat.autoApprove`, where
 * `undefined` means "inherit from the app". The same shape whether it came
 * from the loaded config or from the pane, so "did anything change?" is a
 * plain comparison and the save can be diffed into a patch (`null` for a key
 * that went back to inheriting).
 */
export interface ChatDefaultsDraft {
  harness?: HarnessKind;
  mode?: string;
  effort?: Effort;
  model?: string;
  showInjectedContext?: boolean;
  autoApprove?: boolean;
  /** `defaults.terminalBackend` — only offered when a plugin registered a backend. */
  terminalBackend?: string;
  /** `defaults.terminalLocations` — `[]` is a pin (no choice), `undefined` inherits the app's. */
  terminalLocations?: string[];
}

/** The manifest patch that turns `saved` into `draft` — only the keys that moved. */
export function chatDefaultsPatch(
  saved: ChatDefaultsDraft,
  draft: ChatDefaultsDraft,
): ProjectDefaultsPatch {
  const out: ProjectDefaultsPatch = {};
  // JSON, not `!==`: `terminalLocations` is an array, and a re-built copy of
  // the same list is not a change worth writing to a committed manifest.
  const moved = <K extends keyof ChatDefaultsDraft>(key: K) =>
    JSON.stringify(saved[key]) !== JSON.stringify(draft[key]);
  const value = <K extends keyof ChatDefaultsDraft>(key: K) => draft[key] ?? null;
  for (const key of [
    "harness",
    "mode",
    "effort",
    "model",
    "showInjectedContext",
    "terminalBackend",
    "terminalLocations",
  ] as const) {
    if (moved(key)) (out.defaults ??= {})[key] = value(key) as never;
  }
  if (moved("autoApprove")) out.spawnChat = { autoApprove: value("autoApprove") };
  return out;
}

/**
 * A whole-block override (`agentContext:`, `retention:`) with every key that
 * says nothing removed — `undefined`, and an object left empty by clearing all
 * of its keys.
 *
 * Both blocks are edited by setting a key to `undefined` to go back to
 * inheriting, so without this a project that authored nothing, after a pin and
 * its reset, holds `{ memory: {} }` — which is not `null`, so the page would
 * read as unsaved over an edit that changed nothing. `null` and `{}` are the
 * same answer for the same reason.
 */
export function pruneOverrides<T extends object>(block: T | null | undefined): T {
  const walk = (v: unknown): unknown => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const p = walk(x);
      if (p === undefined) continue;
      if (p && typeof p === "object" && !Array.isArray(p) && !Object.keys(p).length) continue;
      out[k] = p;
    }
    return out;
  };
  return walk(block ?? {}) as T;
}

/** Whether a whole-block draft says anything different from the file. */
export function overridesDirty<T extends object>(draft: T | null, saved: T | null | undefined): boolean {
  if (draft === null) return false;
  return JSON.stringify(pruneOverrides(draft)) !== JSON.stringify(pruneOverrides(saved));
}

interface ProjectDraftStore {
  /** Which project these edits belong to — switching projects drops them
   *  rather than carrying one project's workflow into another. */
  projectId: string | null;
  /** null = no local edits, so a watcher edit or another client shows through
   *  instead of being shadowed by a stale copy. */
  workflow: WorkflowConfig | null;
  /** null = untouched; `undefined` is a deliberate reset to app inheritance. */
  shellFilter: ShellTranscriptFilter | undefined | null;
  /** null = untouched; `undefined` is a deliberate return to the app's layout. */
  sidebar: SidebarLayout | undefined | null;
  /** null = untouched, like `workflow`. */
  chatDefaults: ChatDefaultsDraft | null;
  /**
   * `agentContext:` and `retention:` — null = untouched. Each is saved as a
   * WHOLE block, so the first edit must start from what is in `project.yaml`
   * (the panes patch `draft ?? saved`), or a save would drop every override
   * the pane didn't happen to render.
   */
  agentContext: ProjectAgentContext | null;
  retention: ProjectRetention | null;
  bind: (projectId: string | null) => void;
  setWorkflow: (workflow: WorkflowConfig) => void;
  setShellFilter: (filter: ShellTranscriptFilter | undefined) => void;
  setSidebar: (layout: SidebarLayout | undefined | null) => void;
  setChatDefaults: (draft: ChatDefaultsDraft) => void;
  setAgentContext: (draft: ProjectAgentContext) => void;
  setRetention: (draft: ProjectRetention) => void;
  discard: () => void;
}

/** Every project draft at "no local edits". One list, so a new draft can't be
 *  left out of `bind` (and leak across projects) or `discard`. */
const UNTOUCHED = {
  workflow: null,
  shellFilter: null,
  sidebar: null,
  chatDefaults: null,
  agentContext: null,
  retention: null,
} as const;

export const useProjectSettingsDraft = create<ProjectDraftStore>((set) => ({
  projectId: null,
  ...UNTOUCHED,
  bind: (projectId) =>
    set((s) => (s.projectId === projectId ? s : { projectId, ...UNTOUCHED })),
  setWorkflow: (workflow) => set({ workflow }),
  setShellFilter: (shellFilter) => set({ shellFilter }),
  setSidebar: (sidebar) => set({ sidebar }),
  setChatDefaults: (chatDefaults) => set({ chatDefaults }),
  setAgentContext: (agentContext) => set({ agentContext }),
  setRetention: (retention) => set({ retention }),
  discard: () => set(UNTOUCHED),
}));
