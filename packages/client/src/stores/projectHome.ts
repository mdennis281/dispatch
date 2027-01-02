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
  ProjectActivitySchema,
  ProjectPulseSchema,
  type HomeWindow,
  type ProjectActivity,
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

interface ProjectHomeStore {
  window: HomeWindow;
  pulses: Record<string, ProjectPulse>;
  /** By {@link activityKey}. */
  activity: Record<string, ProjectActivity>;
  loading: Record<string, boolean>;
  /** Of the last read, by project for its history and by {@link activityKey} for its activity. */
  errors: Record<string, string | undefined>;
  setWindow: (window: HomeWindow) => void;
  loadPulse: (projectId: string) => Promise<void>;
  loadActivity: (projectId: string, window: HomeWindow) => Promise<void>;
}

export const activityKey = (projectId: string, window: HomeWindow): string => `${projectId} ${window}`;

/** So that an older answer cannot replace a newer one. */
const asked = new Map<string, number>();

/**
 * Read one of the two, and say how that went under `key`.
 *
 * `api` reports an answer of the wrong shape and passes it on. A project switch lands on
 * this page and the page draws straight from the answer, so here one is a failed read.
 */
async function read<T>(
  key: string,
  request: () => Promise<T>,
  fits: (answer: T) => boolean,
  store: (answer: T) => void,
): Promise<void> {
  const turn = (asked.get(key) ?? 0) + 1;
  asked.set(key, turn);
  const report = (loading: boolean, error?: string) =>
    useProjectHome.setState((s) => ({
      loading: { ...s.loading, [key]: loading },
      errors: { ...s.errors, [key]: loading ? s.errors[key] : error },
    }));
  report(true);
  let error: string | undefined;
  try {
    const answer = await request();
    if (asked.get(key) !== turn) return;
    if (fits(answer)) store(answer);
    else error = "the answer could not be read";
  } catch (err) {
    if (asked.get(key) !== turn) return;
    error = err instanceof Error ? err.message : String(err);
  }
  report(false, error);
}

export const useProjectHome = create<ProjectHomeStore>((set, get) => ({
  window: "7d",
  pulses: load(),
  activity: {},
  loading: {},
  errors: {},
  setWindow: (window) => set({ window }),

  loadPulse: (projectId) =>
    read(
      projectId,
      () => api.projects.pulse(projectId),
      (pulse) => ProjectPulseSchema.safeParse(pulse).success,
      (pulse) => {
        set((s) => ({ pulses: { ...s.pulses, [projectId]: pulse } }));
        keep(get().pulses);
      },
    ),

  loadActivity: (projectId, window) => {
    const key = activityKey(projectId, window);
    return read(
      key,
      () => api.projects.activity(projectId, window),
      (activity) => ProjectActivitySchema.safeParse(activity).success,
      (activity) => set((s) => ({ activity: { ...s.activity, [key]: activity } })),
    );
  },
}));
