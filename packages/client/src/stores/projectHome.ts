/**
 * What the project's Home page fetches: the trunk's last month, and which chats were
 * active when. Everything else on the page is in the live stores already.
 *
 * The page never waits for either. The last answer is kept, also across a reload, and
 * shown until the next one is here. Nothing polls: it is read on arrival, when a pull
 * request of the project merges, and by the Reload button.
 */
import { create } from "zustand";
import {
  HOME_WINDOW_MS,
  MetricSeriesResponseSchema,
  ProjectPulseSchema,
  type HomeWindow,
  type MetricSeriesResponse,
  type ProjectPulse,
} from "@dispatch/shared";
import { api } from "../lib/api.js";
import { localStore } from "../lib/localStore.js";

const KEY = "dispatch:project-pulse";
/** A busy month is about 50 KB, and the origin has 5 MB for everything. */
const KEPT = 4;

/** Newest last. */
function load(): Record<string, ProjectPulse> {
  try {
    const raw: unknown = JSON.parse(localStore()?.getItem(KEY) ?? "[]");
    // Checked, because another build may have written it.
    const pulses = (Array.isArray(raw) ? raw : []).flatMap((p) => ProjectPulseSchema.safeParse(p).data ?? []);
    return Object.fromEntries(pulses.map((p) => [p.projectId, p]));
  } catch {
    return {};
  }
}

function keep(pulses: Record<string, ProjectPulse>): void {
  const newest = Object.values(pulses).sort((a, b) => a.computedAt - b.computedAt).slice(-KEPT);
  try {
    localStore()?.setItem(KEY, JSON.stringify(newest));
  } catch {
    /* quota / private mode: the next load asks the server instead */
  }
}

/** Chat activity over one window: counts per chat and hour. */
export interface Activity {
  from: number;
  to: number;
  series: MetricSeriesResponse;
}

interface ProjectHomeStore {
  window: HomeWindow;
  pulses: Record<string, ProjectPulse>;
  /** By {@link activityKey}. */
  activity: Record<string, Activity>;
  loading: Record<string, boolean>;
  errors: Record<string, string | undefined>;
  setWindow: (window: HomeWindow) => void;
  loadPulse: (projectId: string) => Promise<void>;
  loadActivity: (projectId: string, window: HomeWindow) => Promise<void>;
}

export const activityKey = (projectId: string, window: HomeWindow): string => `${projectId} ${window}`;

/** So that an older answer cannot replace a newer one. */
const asked = new Map<string, number>();
const ask = (what: string): (() => boolean) => {
  const turn = (asked.get(what) ?? 0) + 1;
  asked.set(what, turn);
  return () => asked.get(what) === turn;
};

export const useProjectHome = create<ProjectHomeStore>((set, get) => ({
  window: "7d",
  pulses: load(),
  activity: {},
  loading: {},
  errors: {},
  setWindow: (window) => set({ window }),

  loadPulse: async (projectId) => {
    const latest = ask(projectId);
    set((s) => ({ loading: { ...s.loading, [projectId]: true } }));
    let error: string | undefined;
    try {
      const pulse = await api.projects.pulse(projectId);
      if (!latest()) return;
      // `api` reports an answer of the wrong shape and passes it on. This is a whole page
      // that draws from it, and it is what a project switch opens: one would take it down.
      if (!ProjectPulseSchema.safeParse(pulse).success) throw new Error("The server's answer could not be read.");
      set((s) => ({ pulses: { ...s.pulses, [projectId]: pulse } }));
      keep(get().pulses);
    } catch (err) {
      if (!latest()) return;
      error = err instanceof Error ? err.message : String(err);
    }
    set((s) => ({
      loading: { ...s.loading, [projectId]: false },
      errors: { ...s.errors, [projectId]: error },
    }));
  },

  loadActivity: async (projectId, window) => {
    const key = activityKey(projectId, window);
    const latest = ask(key);
    const to = Date.now();
    const from = to - HOME_WINDOW_MS[window];
    try {
      const series = await api.metrics.series({
        from,
        to,
        filter: { projectId: [projectId] },
        groupBy: "chatId",
        bucket: "hour",
        // More than are drawn: reviewers and spawned chats are added to the chat they belong to.
        limit: 50,
      });
      if (latest() && MetricSeriesResponseSchema.safeParse(series).success) set((s) => ({ activity: { ...s.activity, [key]: { from, to, series } } }));
    } catch {
      // The card says nothing was recorded, or goes on showing what was.
    }
  },
}));
