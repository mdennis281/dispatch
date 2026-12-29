/**
 * The load half of a metrics tab that asks ONE query and holds ONE report: Tokens
 * and Pull requests. The tab's store keeps its own controls and says how to ask.
 *
 * `stores/metrics.ts` and `stores/metrics-spans.ts` do not use this: they make
 * several requests and hold some of them across loads, each by its own rule.
 */
import type { BucketCoarsening, MetricBucket } from "@dispatch/shared";
import { latestLoad, REMOUNT_FRESH_MS } from "../lib/latestLoad.js";
import { metricRequest } from "./metrics-window.js";

export interface ReportState<R> {
  rangeId: string;
  bucket: MetricBucket;
  report: R | null;
  /** Set when the picked bucket was too fine for the window and was stepped up. */
  coarsened: BucketCoarsening | null;
  loading: boolean;
  refetching: boolean;
  error: string | null;
}

/** Nothing asked yet. */
export const NO_REPORT = {
  report: null,
  coarsened: null,
  loading: false,
  refetching: false,
  error: null,
};

export function reportLoader<R extends { oldest: number | null }, S extends ReportState<R>>(tab: {
  set: (patch: Partial<S>) => void;
  get: () => S;
  /** What a report answers, for "do I already hold this?". */
  queryKey: (s: S) => string;
  ask: (s: S, scope: { from?: number; to: number; bucket: MetricBucket }, signal: AbortSignal) => Promise<R>;
  /** Said when the failure had no words of its own. */
  failed: string;
}) {
  const set = (patch: Partial<ReportState<R>>) => tab.set(patch as Partial<S>);
  /** See `stores/metrics.ts` — the last click must win, not the slowest reply. */
  const loader = latestLoad(async ({ signal, current, landed }) => {
    const state = tab.get();
    const { rangeId, report } = state;
    set({ refetching: true, loading: report === null, error: null });
    // "All time" starts at the ledger's oldest row, which every report carries.
    // Before the first report there is none, and no `from` is still all time: the
    // server anchors auto sizing at the oldest row itself.
    const oldest = report?.oldest ?? null;
    const req = metricRequest(rangeId, state.bucket, oldest);
    try {
      const res = await tab.ask(
        state,
        { ...(rangeId === "all" && oldest === null ? {} : { from: req.from }), to: req.to, bucket: req.bucket },
        signal,
      );
      if (!current()) return;
      set({ report: res, coarsened: req.coarsened, loading: false, refetching: false });
      landed(tab.queryKey(state));
    } catch (err) {
      if (!current()) return;
      set({ error: err instanceof Error ? err.message : tab.failed, loading: false, refetching: false });
    }
  });
  const load = (): Promise<void> => loader.run();

  return {
    /** Apply a change and re-query once the controls settle. */
    applyAndLoad: (patch: Partial<S>) => {
      tab.set({ ...patch, refetching: true });
      loader.schedule();
    },
    load,
    loadIfStale: () =>
      loader.fresh(tab.queryKey(tab.get()), REMOUNT_FRESH_MS) ? Promise.resolve() : load(),
    cancel: () => {
      loader.cancel();
      set({ loading: false, refetching: false });
    },
  };
}
