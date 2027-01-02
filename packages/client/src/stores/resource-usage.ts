/**
 * The Resources page's history: which range, which level (everything, a project,
 * a chat, one process), and the reports those need.
 *
 * LIVE FIGURES COME FROM ELSEWHERE. `stores/resources` holds the current reading;
 * this holds what was recorded. Both poll only while the page is open.
 */
import { create } from "zustand";
import { latestLoad } from "../lib/latestLoad.js";
import { api } from "../lib/api.js";
import type { UsageQuery, UsageReport } from "@dispatch/shared";
import { UNOWNED_KEY, drawable } from "../components/metrics/resources/usage-shape.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** `every` is how often an open page re-reads it: about once per point drawn. */
export const USAGE_RANGES = [
  { id: "live", label: "Live", long: "the last 15 minutes", ms: 15 * MINUTE, every: 10_000 },
  { id: "1h", label: "1h", long: "the last hour", ms: HOUR, every: 30_000 },
  { id: "6h", label: "6h", long: "the last 6 hours", ms: 6 * HOUR, every: MINUTE },
  { id: "24h", label: "24h", long: "the last 24 hours", ms: DAY, every: 2 * MINUTE },
  { id: "7d", label: "7d", long: "the last 7 days", ms: 7 * DAY, every: 10 * MINUTE },
  { id: "30d", label: "30d", long: "the last 30 days", ms: 30 * DAY, every: 30 * MINUTE },
] as const;

export type UsageRangeId = (typeof USAGE_RANGES)[number]["id"];
const DEFAULT_RANGE: UsageRangeId = "24h";

/**
 * The range to open on: a day, or the shortest that holds all the history there
 * is. Ten minutes of it drawn across a day is a speck at the edge of the chart.
 */
export function openingRange(recordedSince: number | null, now: number): UsageRangeId {
  if (recordedSince === null) return DEFAULT_RANGE;
  const fits = USAGE_RANGES.find((r) => now - recordedSince <= r.ms);
  const day = USAGE_RANGES.find((r) => r.id === DEFAULT_RANGE)!;
  return fits && fits.ms < day.ms ? fits.id : DEFAULT_RANGE;
}

export type UsageSplit = "project" | "chat" | "role";

/** Where the reader is. Each level keeps the ones above it, which is the way back. */
export interface UsagePath {
  projectId?: string;
  chatId?: string;
  processId?: string;
}

/**
 * The split a level can show: inside one project there is nothing to split by
 * project. Worked out rather than stored, so the reader's own pick is still there
 * on the way back up.
 */
export function splitAt(path: UsagePath, picked: UsageSplit): UsageSplit {
  return path.projectId && picked === "project" ? "chat" : picked;
}

export interface UsageReports {
  project?: UsageReport;
  /** Every chat in scope, at trend resolution. */
  chat?: UsageReport;
  /** The busiest chats again, at chart resolution. */
  topChats?: UsageReport;
  role?: UsageReport;
  process?: UsageReport;
}

const CHART_POINTS = 120;
/** A table trend is under 100px wide, and there is one for every chat in 30 days. */
const TREND_POINTS = 30;
/** How many groups the chart names before folding the rest. */
export const CHART_GROUPS = 6;

/** The reports one view needs, before the busiest chats are known. */
export function usageQueries(
  path: UsagePath,
  split: UsageSplit,
  window: { from: number; to: number },
): Partial<Record<keyof UsageReports, UsageQuery>> {
  if (path.chatId) {
    const scope = { ...window, chatIds: [path.chatId], buckets: CHART_POINTS };
    return {
      // For its totals: kinds overlap in time, so theirs cannot be added into the chat's.
      chat: { ...scope, groupBy: "chat", buckets: TREND_POINTS },
      role: { ...scope, groupBy: "role" },
      process: { ...scope, groupBy: "process" },
    };
  }
  const scope = { ...window, ...(path.projectId ? { projectId: path.projectId } : {}) };
  const chart = { ...scope, buckets: CHART_POINTS };
  return {
    chat: { ...scope, groupBy: "chat", buckets: TREND_POINTS },
    ...(path.projectId ? {} : { project: { ...chart, groupBy: "project" as const } }),
    // A project's own total is the sum of its kinds, so that level always needs them.
    ...(path.projectId || split === "role" ? { role: { ...chart, groupBy: "role" as const } } : {}),
  };
}

interface UsageStore {
  rangeId: UsageRangeId;
  /** What the reader picked; {@link splitAt} says what a level shows. */
  split: UsageSplit;
  path: UsagePath;
  reports: UsageReports;
  /** Nothing to show for this level yet. */
  loading: boolean;
  /** A change the reader made is on its way; the last answer is still up. */
  refetching: boolean;
  error: string | null;
  setRange: (id: UsageRangeId) => void;
  setSplit: (split: UsageSplit) => void;
  go: (path: UsagePath) => void;
  load: () => Promise<void>;
  /** Load now and keep current; call the disposer when the page goes away. */
  subscribe: () => () => void;
}

export const useResourceUsage = create<UsageStore>((set, get) => {
  let timer: ReturnType<typeof setInterval> | undefined;
  let subscribers = 0;
  /** The reader has chosen a range, or the opening one has been settled. */
  let rangeSettled = false;

  const loader = latestLoad(async ({ signal, current }) => {
    const { rangeId, path, split: picked } = get();
    const split = splitAt(path, picked);
    const to = Date.now();
    const range = USAGE_RANGES.find((r) => r.id === rangeId)!;
    const window = { from: to - range.ms, to };
    const read = async (q: UsageQuery) => drawable(await api.resources.history(q, signal));
    try {
      const queries = Object.entries(usageQueries(path, split, window));
      const reports: UsageReports = Object.fromEntries(
        await Promise.all(queries.map(async ([name, q]) => [name, await read(q)] as const)),
      );
      const first = Object.values(reports)[0];
      if (!rangeSettled && first && current()) {
        rangeSettled = true;
        const opening = openingRange(first.recordedSince, to);
        // Asked again at the range that fits; this answer is never shown.
        if (opening !== rangeId) return change({ rangeId: opening });
      }
      if (reports.chat && split === "chat" && !path.chatId) {
        const chatIds = reports.chat.groups
          .filter((g) => g.chatId)
          .sort((a, b) => b.totals.coreMs - a.totals.coreMs)
          .slice(0, CHART_GROUPS)
          .map((g) => g.chatId!);
        if (chatIds.length) {
          const top = await read({ ...window, chatIds, groupBy: "chat", buckets: CHART_POINTS });
          // Asked for by chat, so what no chat owns is not in it. The project
          // report has that, at the same steps.
          const own = reports.project?.groups.find((g) => g.key === UNOWNED_KEY);
          reports.topChats = own ? { ...top, groups: [...top.groups, own] } : top;
        }
      }
      if (current()) set({ reports, loading: false, refetching: false, error: null });
    } catch (err) {
      if (!current()) return;
      const error = err instanceof Error ? err.message : "Could not load resource history.";
      set({ error, loading: false, refetching: false });
    }
  });

  const arm = () => {
    clearInterval(timer);
    timer = undefined;
    if (!subscribers) return;
    const { every } = USAGE_RANGES.find((r) => r.id === get().rangeId)!;
    timer = setInterval(() => {
      // A tab in the background has nobody reading it, and a read still out must
      // be left to finish: a new one would abort it, and a slow server would
      // then never get an answer onto the page.
      if (!document.hidden && !loader.inFlight()) void loader.run();
    }, every);
  };
  const change = (patch: Partial<UsageStore>) => {
    set({ ...patch, refetching: true });
    arm();
    void loader.run();
  };

  return {
    rangeId: DEFAULT_RANGE,
    split: "project",
    path: {},
    reports: {},
    loading: false,
    refetching: false,
    error: null,

    setRange: (rangeId) => {
      rangeSettled = true;
      change({ rangeId });
    },
    setSplit: (split) => change({ split }),
    go: (path) => {
      const from = get().path;
      // A process is a closer look at its chat's report, which is already here.
      if (path.chatId && path.chatId === from.chatId) return set({ path });
      change({ path, reports: {}, loading: true });
    },
    load: () => {
      set({ refetching: true });
      return loader.run();
    },
    subscribe: () => {
      subscribers += 1;
      if (subscribers === 1) {
        set({ loading: Object.keys(get().reports).length === 0 });
        void loader.run();
        arm();
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        subscribers -= 1;
        if (subscribers) return;
        arm();
        loader.cancel();
        set({ loading: false, refetching: false });
      };
    },
  };
});
