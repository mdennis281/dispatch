/**
 * The Pull requests tab's state — one query, one response, like the Tokens tab
 * (see `stores/metrics-tokens.ts`, whose load rules these are).
 */
import { create } from "zustand";
import type {
  BucketCoarsening,
  MetricBucket,
  PrFlowReport,
  PrFlowStat,
} from "@dispatch/shared";
import { api } from "../lib/api.js";
import { latestLoad, REMOUNT_FRESH_MS } from "../lib/latestLoad.js";
import { clearFilterDim, toggleFilterValue } from "./metrics-filter.js";
import type { ChartKind } from "./metrics.js";
import { metricRequest } from "./metrics-window.js";

export type PrFlowFilter = Partial<Record<"projectId", string[]>>;
/** What the chart plots: a series per stage, or start → merged as one. */
export type PrFlowSplit = "stage" | "total";

interface PrFlowStore {
  rangeId: string;
  filter: PrFlowFilter;
  stat: PrFlowStat;
  bucket: MetricBucket;
  chart: ChartKind;
  split: PrFlowSplit;

  report: PrFlowReport | null;
  coarsened: BucketCoarsening | null;
  loading: boolean;
  refetching: boolean;
  error: string | null;

  setRange: (id: string) => void;
  setStat: (stat: PrFlowStat) => void;
  setBucket: (bucket: MetricBucket) => void;
  setChart: (chart: ChartKind) => void;
  setSplit: (split: PrFlowSplit) => void;
  toggleFilter: (dim: "projectId", value: string) => void;
  clearFilter: (dim?: "projectId") => void;
  load: () => Promise<void>;
  loadIfStale: () => Promise<void>;
  cancel: () => void;
}

const queryKey = (s: Pick<PrFlowStore, "rangeId" | "filter" | "stat" | "bucket">) =>
  JSON.stringify([s.rangeId, s.filter, s.stat, s.bucket]);

export const usePrFlow = create<PrFlowStore>((set, get) => {
  const loader = latestLoad(async ({ signal, current, landed }) => {
    const state = get();
    const { rangeId, filter, stat, report } = state;
    set({ refetching: true, loading: report === null, error: null });
    const req = metricRequest(rangeId, state.bucket, report?.oldest ?? null);
    try {
      const res = await api.metrics.prFlow(
        {
          // Without a known oldest row, no `from` is what means "all time".
          ...(rangeId === "all" && report?.oldest == null ? {} : { from: req.from }),
          to: req.to,
          projectIds: filter.projectId,
          stat,
          bucket: req.bucket,
        },
        signal,
      );
      if (!current()) return;
      set({ report: res, coarsened: req.coarsened, loading: false, refetching: false });
      landed(queryKey(state));
    } catch (err) {
      if (!current()) return;
      set({
        error: err instanceof Error ? err.message : "Could not load pull request timings.",
        loading: false,
        refetching: false,
      });
    }
  });
  const load = (): Promise<void> => loader.run();
  const applyAndLoad = (patch: Partial<PrFlowStore>) => {
    set({ ...patch, refetching: true });
    loader.schedule();
  };

  return {
    // Weeks over a quarter: a day holds too few PRs for its median to be a
    // trend, and a slowdown is a thing you see over weeks.
    rangeId: "90d",
    bucket: "week",
    filter: {},
    // Median, not average. A PR parked for ten days is ten days, and one of
    // those moves a week's average more than every other PR in it together.
    stat: "median",
    chart: "line",
    split: "stage",

    report: null,
    coarsened: null,
    loading: false,
    refetching: false,
    error: null,

    setRange: (rangeId) => applyAndLoad({ rangeId }),
    setStat: (stat) => applyAndLoad({ stat }),
    setBucket: (bucket) => applyAndLoad({ bucket }),
    // Geometry only: the report already holds both splits.
    setChart: (chart) => set({ chart }),
    setSplit: (split) => set({ split }),
    toggleFilter: (dim, value) => applyAndLoad({ filter: toggleFilterValue(get().filter, dim, value) }),
    clearFilter: (dim) => applyAndLoad({ filter: clearFilterDim(get().filter, dim) }),

    load,
    loadIfStale: () =>
      loader.fresh(queryKey(get()), REMOUNT_FRESH_MS) ? Promise.resolve() : load(),
    cancel: () => {
      loader.cancel();
      set({ loading: false, refetching: false });
    },
  };
});
