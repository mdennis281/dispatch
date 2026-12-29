/**
 * The Tokens tab's state — one query, one response.
 *
 * Shaped like `stores/metrics.ts` (a shared window + filter, every control
 * re-queries, debounced/aborting/generation-guarded loads via
 * `lib/latestLoad.ts`) but with ONE request where that store
 * makes four: the token ledger is one row per turn × model, small enough that
 * the server answers chart, table and pick-lists together, and one response
 * cannot disagree with itself the way four racing ones can.
 */
import { create } from "zustand";
import { clearFilterDim, toggleFilterValue } from "./metrics-filter.js";
import type {
  MetricBucket,
  TokenDimension,
  TokenFilter,
  TokenMeasure,
  TokenReport,
} from "@dispatch/shared";
import { api } from "../lib/api.js";
import type { ChartKind } from "./metrics.js";
import { NO_REPORT, reportLoader, type ReportState } from "./metrics-report.js";

interface TokenMetricsStore extends ReportState<TokenReport> {
  filter: TokenFilter;
  groupBy: TokenDimension;
  measure: TokenMeasure;
  limit: number;
  chart: ChartKind;

  setRange: (id: string) => void;
  setGroupBy: (dim: TokenDimension) => void;
  setMeasure: (m: TokenMeasure) => void;
  setBucket: (b: MetricBucket) => void;
  setLimit: (n: number) => void;
  setChart: (c: ChartKind) => void;
  toggleFilter: (dim: TokenDimension, value: string) => void;
  clearFilter: (dim?: TokenDimension) => void;
  /** Re-run the query now (the Reload button). */
  load: () => Promise<void>;
  /** A mount's load: skipped while the held result for this query is fresh. */
  loadIfStale: () => Promise<void>;
  /** Abandon whatever is pending or in flight — the subpage unmounted. */
  cancel: () => void;
}

/** What a report answers, for "do I already hold this?". */
function queryKey(
  s: Pick<TokenMetricsStore, "rangeId" | "filter" | "groupBy" | "measure" | "bucket" | "limit">,
) {
  return JSON.stringify([s.rangeId, s.filter, s.groupBy, s.measure, s.bucket, s.limit]);
}

export const useTokenMetrics = create<TokenMetricsStore>((set, get) => {
  const { applyAndLoad, ...loads } = reportLoader<TokenReport, TokenMetricsStore>({
    set,
    get,
    queryKey,
    ask: ({ filter, groupBy, measure, limit }, scope, signal) =>
      api.metrics.tokens({ ...scope, filter, groupBy, measure, limit }, signal),
    failed: "Could not load token usage.",
  });

  return {
    rangeId: "30d",
    filter: {},
    // Account first: "which login is burning my budget" is the question this
    // tab was asked to answer. Model is one click away.
    groupBy: "subscription",
    measure: "total",
    bucket: "auto",
    limit: 8,
    chart: "stacked-bar",

    ...NO_REPORT,

    setRange: (rangeId) => applyAndLoad({ rangeId }),
    setGroupBy: (groupBy) => applyAndLoad({ groupBy }),
    setMeasure: (measure) => applyAndLoad({ measure }),
    setBucket: (bucket) => applyAndLoad({ bucket }),
    setLimit: (limit) => applyAndLoad({ limit }),
    // Geometry only — the same series render as lines or bars. No refetch.
    setChart: (chart) => set({ chart }),

    toggleFilter: (dim, value) => applyAndLoad({ filter: toggleFilterValue(get().filter, dim, value) }),
    clearFilter: (dim) => applyAndLoad({ filter: clearFilterDim(get().filter, dim) }),

    ...loads,
  };
});
