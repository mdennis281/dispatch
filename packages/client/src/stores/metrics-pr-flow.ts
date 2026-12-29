/**
 * The Pull requests tab's state — one query, one response, like the Tokens tab
 * (see `stores/metrics-tokens.ts`, whose load rules these are).
 */
import { create } from "zustand";
import type {
  MetricBucket,
  PrFlowReport,
  PrFlowStat,
} from "@dispatch/shared";
import { api } from "../lib/api.js";
import { clearFilterDim, toggleFilterValue } from "./metrics-filter.js";
import type { ChartKind } from "./metrics.js";
import { NO_REPORT, reportLoader, type ReportState } from "./metrics-report.js";

export type PrFlowFilter = Partial<Record<"projectId", string[]>>;
/** What the chart plots: a series per stage, or start → merged as one. */
export type PrFlowSplit = "stage" | "total";

interface PrFlowStore extends ReportState<PrFlowReport> {
  filter: PrFlowFilter;
  stat: PrFlowStat;
  chart: ChartKind;
  split: PrFlowSplit;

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
  const { applyAndLoad, ...loads } = reportLoader<PrFlowReport, PrFlowStore>({
    set,
    get,
    queryKey,
    ask: ({ filter, stat }, scope, signal) =>
      api.metrics.prFlow({ ...scope, projectIds: filter.projectId, stat }, signal),
    failed: "Could not load pull request timings.",
  });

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

    ...NO_REPORT,

    setRange: (rangeId) => applyAndLoad({ rangeId }),
    setStat: (stat) => applyAndLoad({ stat }),
    setBucket: (bucket) => applyAndLoad({ bucket }),
    // Geometry only: the report already holds both splits.
    setChart: (chart) => set({ chart }),
    setSplit: (split) => set({ split }),
    toggleFilter: (dim, value) => applyAndLoad({ filter: toggleFilterValue(get().filter, dim, value) }),
    clearFilter: (dim) => applyAndLoad({ filter: clearFilterDim(get().filter, dim) }),

    ...loads,
  };
});
