/** Measurements over time: the homepage, provider usage, the Metrics view, codebase growth. */
import type {
  UsageSnapshot,
  UsageOverview,
  ResetSpendResult,
  ChatRuntimeResponse,
  MetricDimension,
  MetricEvent,
  MetricFacetsResponse,
  MetricFilter,
  MetricQueryInput,
  PrFlowQueryInput,
  PrFlowReport,
  TokenQueryInput,
  TokenReport,
  LimitQueryInput,
  LimitReport,
  MetricSeriesResponse,
  MetricSpan,
  MetricSpanDimension,
  MetricSpanFacetsResponse,
  MetricSpanFilter,
  MetricSpanQueryInput,
  MetricSpanSeriesResponse,
  MetricSpanSummary,
  MetricSpanTotalsResponse,
  MetricTotalsResponse,
  HomeOverview,
  HomeWindow,
  HarnessKind,
  GrowthFrame,
  GrowthProgress,
  GrowthReport,
} from "@dispatch/shared";
import {
  ChatRuntimeResponseSchema,
  HomeOverviewSchema,
  MetricEventSchema,
  MetricFacetsResponseSchema,
  MetricSeriesResponseSchema,
  MetricSpanFacetsResponseSchema,
  MetricSpanSchema,
  MetricSpanSeriesResponseSchema,
  MetricSpanSummarySchema,
  MetricSpanTotalsResponseSchema,
  MetricTotalsResponseSchema,
  ResetSpendResultSchema,
  UsageOverviewSchema,
  UsageSnapshotSchema,
} from "@dispatch/shared";
import { get, stream, post, qs } from "./http.js";

/** Whose usage: an account, and/or the provider whose default account to read. */
export interface UsageTarget {
  harness: HarnessKind;
  subscriptionId?: string;
}

function usageQuery(target: UsageTarget): string {
  const q = new URLSearchParams({ harness: target.harness });
  if (target.subscriptionId) q.set("subscription", target.subscriptionId);
  return q.toString();
}

/**
 * The homepage. ONE call for the whole page — see `server/services/home.ts`
 * for why, and for what is deliberately not in it.
 */
export const home = {
  /** `force` bypasses the server's cache and waits for a fresh rollup. */
  overview: (window: HomeWindow, force = false) =>
    get<HomeOverview>(`/api/home?window=${window}${force ? "&force=1" : ""}`, HomeOverviewSchema),
};

/* subscription usage (5h + weekly) for the header meter */
export const usage = {
  /** One ACCOUNT's windows; a bare provider means that provider's default account. */
  get: (target: UsageTarget) =>
    get<UsageSnapshot>(`/api/usage?${usageQuery(target)}`, UsageSnapshotSchema),
  /** Force a fresh fetch now (the "refresh" button). */
  refresh: (target: UsageTarget) =>
    post<UsageSnapshot>(`/api/usage/refresh?${usageQuery(target)}`, undefined, UsageSnapshotSchema),
  /** Every logged-in account's windows at once — the card's stacked list. */
  overview: (refresh = false) =>
    get<UsageOverview>(`/api/usage/subscriptions${refresh ? "?refresh=1" : ""}`, UsageOverviewSchema),
  /** Spend one early reset on an account (Codex). Not refundable. */
  spendReset: (subscriptionId: string) =>
    post<ResetSpendResult>(
      `/api/usage/reset?subscription=${encodeURIComponent(subscriptionId)}`,
      undefined,
      ResetSpendResultSchema,
    ),
};

/* the usage ledger behind the Metrics view.
 *
 * POST for reads, matching the server: the query carries a filter map
 * (dimension → allowed values), which has no honest query-string form and
 * would hit the URL length limit the first time someone selects thirty tools.
 */
export const metrics = {
  series: (query: MetricQueryInput, signal?: AbortSignal) =>
    post<MetricSeriesResponse>("/api/metrics/series", query, MetricSeriesResponseSchema, signal),
  totals: (query: MetricQueryInput & { groupBy: MetricDimension }, signal?: AbortSignal) =>
    post<MetricTotalsResponse>("/api/metrics/totals", query, MetricTotalsResponseSchema, signal),
  facets: (scope: { from?: number; to?: number; filter?: MetricFilter }, signal?: AbortSignal) =>
    post<MetricFacetsResponse>("/api/metrics/facets", scope, MetricFacetsResponseSchema, signal),
  recent: (
    scope: { from?: number; to?: number; filter?: MetricFilter; limit?: number },
    signal?: AbortSignal,
  ) => post<MetricEvent[]>("/api/metrics/recent", scope, MetricEventSchema.array(), signal),
  stats: () => get<{ rows: number; buffered: number; dropped: number }>("/api/metrics/stats"),
  /** Total runtime per chat, all time — one small object for every chat. */
  chatRuntime: () => get<ChatRuntimeResponse>("/api/metrics/chat-runtime", ChatRuntimeResponseSchema),
  prune: (before: number) => post<{ deleted: number }>("/api/metrics/prune", { before }),
  /** How long merged PRs took, by stage — the Pull requests tab, in one read. */
  prFlow: (query: PrFlowQueryInput, signal?: AbortSignal) =>
    post<PrFlowReport>("/api/metrics/pr-flow", query, undefined, signal),
  /** Tokens and cost by account × model — the Tokens tab, in one read. */
  tokens: (query: TokenQueryInput, signal?: AbortSignal) =>
    post<TokenReport>("/api/metrics/tokens", query, undefined, signal),
  /** Every account's limit windows over time, plus resets and anomalies. */
  limits: (query: LimitQueryInput, signal?: AbortSignal) =>
    post<LimitReport>("/api/metrics/limits", query, undefined, signal),

  /* The RUNTIME half — the same window, answered in milliseconds.
   *
   * Its own paths rather than a `measure` flag on the five above: a span has
   * a `state` where an event has a `category`, so one endpoint would have to
   * accept a filter it might reject and return a union the caller narrows
   * anyway. `summary` has no counterpart at all — it is the hero row, and
   * there is no honest single-number equivalent for a count ledger. */
  spans: {
    series: (query: MetricSpanQueryInput, signal?: AbortSignal) =>
      post<MetricSpanSeriesResponse>("/api/metrics/spans/series", query, MetricSpanSeriesResponseSchema, signal),
    totals: (
      query: MetricSpanQueryInput & { groupBy: MetricSpanDimension },
      signal?: AbortSignal,
    ) => post<MetricSpanTotalsResponse>("/api/metrics/spans/totals", query, MetricSpanTotalsResponseSchema, signal),
    summary: (
      scope: { from?: number; to?: number; filter?: MetricSpanFilter },
      signal?: AbortSignal,
    ) => post<MetricSpanSummary>("/api/metrics/spans/summary", scope, MetricSpanSummarySchema, signal),
    facets: (
      scope: { from?: number; to?: number; filter?: MetricSpanFilter },
      signal?: AbortSignal,
    ) => post<MetricSpanFacetsResponse>("/api/metrics/spans/facets", scope, MetricSpanFacetsResponseSchema, signal),
    recent: (
      scope: { from?: number; to?: number; filter?: MetricSpanFilter; limit?: number },
      signal?: AbortSignal,
    ) => post<MetricSpan[]>("/api/metrics/spans/recent", scope, MetricSpanSchema.array(), signal),
  },
};

/**
 * Codebase growth — a walk of the project's git history, streamed. The
 * promise resolves with the report once the `result` frame lands; every
 * progress frame before it goes to `onProgress`. There is no cached form of
 * this call on purpose (see `shared/growth.ts`).
 */
export const growth = {
  walk: async (
    projectId: string,
    onProgress: (p: GrowthProgress) => void,
    signal?: AbortSignal,
  ): Promise<GrowthReport> => {
    let report: GrowthReport | null = null;
    let failure: string | null = null;
    await stream<GrowthFrame>(
      `/api/metrics/growth${qs({ projectId })}`,
      (frame) => {
        if (frame.type === "progress") onProgress(frame.progress);
        else if (frame.type === "result") report = frame.report;
        else failure = frame.error;
      },
      signal,
    );
    if (failure) throw new Error(failure);
    if (!report) throw new Error("the growth walk ended without a result");
    return report;
  },
};
