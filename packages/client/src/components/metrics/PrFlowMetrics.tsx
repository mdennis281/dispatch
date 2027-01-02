/**
 * The Pull requests subpage — how long a PR takes from the start of its work to
 * its merge, and which stage is getting slower.
 *
 * The other tabs start from what agents did. This one starts from what LANDED,
 * because "is the workflow slowing down, and where" is a question about PRs: a
 * week with twice the shell time may simply have shipped twice as much.
 */
import { useEffect, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { GitMerge, GitPullRequest, Hourglass } from "lucide-react";
import {
  PR_FLOW_STAT_LABELS,
  PR_STAGES,
  PR_STAGE_HINTS,
  PR_STAGE_LABELS,
  type PrFlowReport,
  type PrFlowRow,
  type PrFlowStat,
  type PrFlowSummary,
  type PrStage,
} from "@dispatch/shared";
import { Select } from "../ui/Select.js";
import { isBarChart, CHART_KIND_LABELS, type ChartKind } from "../../stores/metrics.js";
import { usePrFlow, type PrFlowSplit } from "../../stores/metrics-pr-flow.js";
import { useProjects } from "../../stores/projects.js";
import { BUCKET_OPTIONS } from "./ChartControls.js";
import { ChartLegend, MetricsChart } from "./MetricsChart.js";
import { FacetRow } from "./MetricsFilters.js";
import { Card, ChartCard, CoarseNote, Hero, MetricsPage, StatTile, ago, count } from "./chrome.js";
import { axisDuration, durationTicks, formatDuration } from "./duration.js";
import type { DimLabeller } from "./labels.js";
import { useChartPalette } from "./palette.js";
import { cn } from "../../lib/cn.js";

const DIMS = ["projectId"] as const;
const DIM_LABELS = { projectId: "Project" };
const STATS: readonly PrFlowStat[] = ["median", "average", "p90"];
const KINDS: readonly ChartKind[] = ["line", "stacked-bar", "grouped-bar"];
const SPLITS: { value: PrFlowSplit; label: string }[] = [
  { value: "stage", label: "Each stage" },
  { value: "total", label: "Start to merge" },
];

const TOTAL_KEY = "total";
const seriesLabel = (key: string) =>
  key === TOTAL_KEY ? "Start to merge" : (PR_STAGE_LABELS[key as PrStage] ?? key);
const time = (ms: number | null) => (ms === null ? "—" : formatDuration(ms));

/** Too few PRs on either side and a change is one odd PR, not a trend. */
const MIN_FOR_TREND = 5;

/** How a median moved against the window before. Null when it can't be said. */
export function trend(
  current: PrFlowSummary,
  previous: PrFlowSummary,
): { text: string; slower: boolean; notable: boolean } | null {
  if (current.median === null || previous.median === null) return null;
  if (current.n < MIN_FOR_TREND || previous.n < MIN_FOR_TREND) return null;
  const diff = current.median - previous.median;
  // Under a minute AND under a fifth is noise at the scale these stages run.
  const notable =
    Math.abs(diff) >= 60_000 && Math.abs(diff) >= Math.max(previous.median, 1) * 0.2;
  if (!notable) return { text: "About the same", slower: false, notable };
  return {
    text: `${formatDuration(Math.abs(diff))} ${diff > 0 ? "slower" : "faster"}`,
    slower: diff > 0,
    notable,
  };
}

const DAY = 86_400_000;

/**
 * PRs merged per week, or per day when the window is too short to hold weeks.
 *
 * Divided by the time covered rather than averaged over the bars: the first and
 * last bars are usually part-weeks, and averaging them in reads as a slowdown.
 */
export function throughput(
  r: Pick<PrFlowReport, "from" | "to" | "oldest"> & {
    summary: Pick<PrFlowReport["summary"], "merged" | "previousMerged">;
  },
): { unit: "day" | "week"; rate: number; change: number | null } {
  // At least a day, or one PR an hour into a new ledger is "168 a week".
  const span = Math.max(r.to - r.from, DAY);
  const unit = span >= 14 * DAY ? "week" : "day";
  const { merged, previousMerged } = r.summary;
  // The period before must be measured end to end, or history that simply was
  // not recorded shows up as growth.
  const comparable =
    r.oldest !== null &&
    r.oldest <= r.from - (r.to - r.from) &&
    merged >= MIN_FOR_TREND &&
    previousMerged >= MIN_FOR_TREND;
  return {
    unit,
    rate: merged / (span / (unit === "week" ? 7 * DAY : DAY)),
    change: comparable ? merged / previousMerged - 1 : null,
  };
}

/** The bars that hold only part of their bucket: cut by the window, or not over yet. */
export function partialBuckets(
  r: Pick<PrFlowReport, "bucket" | "buckets" | "from" | "to">,
): Set<number> {
  const out = new Set<number>();
  const first = r.buckets[0];
  const last = r.buckets[r.buckets.length - 1];
  if (first === undefined || last === undefined) return out;
  if (first < r.from) out.add(first);
  const d = new Date(last);
  const end =
    r.bucket === "month"
      ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
      : last + { hour: DAY / 24, day: DAY, week: 7 * DAY }[r.bucket];
  if (end > r.to) out.add(last);
  return out;
}

const oneDecimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 0 });
const MERGED_KEY = "merged";
const mergedLabel = () => "PRs merged";

function ThroughputCard({ report, color }: { report: PrFlowReport; color: string }) {
  const time = useMemo(
    () =>
      report.buckets.length
        ? {
            buckets: report.buckets,
            bucket: report.bucket,
            series: [
              { key: MERGED_KEY, label: mergedLabel(), total: report.summary.merged, values: report.merged },
            ],
          }
        : null,
    [report],
  );
  const faded = useMemo(() => partialBuckets(report), [report]);
  const colorer = useMemo(() => () => color, [color]);
  return (
    <Card
      title={`Pull requests merged per ${report.bucket}`}
      icon={<GitMerge />}
      note="Same buckets as the chart above"
    >
      <div className="p-3">
        <MetricsChart
          kind="grouped-bar"
          time={time}
          share={null}
          label={mergedLabel}
          format={count}
          color={colorer}
          faded={faded}
          height={200}
        />
        {faded.size > 0 && (
          <p className="mt-2 text-2xs text-faint">
            Faint bars cover only part of their {report.bucket}.
          </p>
        )}
      </div>
    </Card>
  );
}

function Trend({ current, previous }: { current: PrFlowSummary; previous: PrFlowSummary }) {
  const t = trend(current, previous);
  if (!t) return <span className="text-faint">—</span>;
  return (
    <span className={cn(!t.notable ? "text-faint" : t.slower ? "text-danger" : "text-success")}>
      {t.text}
    </span>
  );
}

/* ------------------------------------------------------------------ tables */

const TH = "px-2 py-1.5 font-medium";
const NUM = "cm-mono px-2 py-1.5 text-right tabular-nums";

function StageTable({ report, color }: { report: PrFlowReport; color: (key: string) => string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="text-2xs text-muted">
            <th className={cn(TH, "text-left")}>Stage</th>
            <th className={cn(TH, "text-right")}>Median</th>
            <th className={cn(TH, "text-right")}>Average</th>
            <th className={cn(TH, "text-right")}>90th percentile</th>
            <th className={cn(TH, "text-right")}>Median vs the period before</th>
            <th className={cn(TH, "text-right")}>PRs</th>
          </tr>
        </thead>
        <tbody>
          {PR_STAGES.map((stage) => {
            const { current, previous } = report.summary.stages[stage];
            return (
              <tr key={stage} className="border-t border-line-soft">
                <td className="px-2 py-1.5">
                  <span className="flex items-center gap-2">
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-sm"
                      style={{ background: color(stage) }}
                    />
                    <span className="text-secondary">{PR_STAGE_LABELS[stage]}</span>
                    <span className="text-2xs text-faint">{PR_STAGE_HINTS[stage]}</span>
                  </span>
                </td>
                <td className={cn(NUM, "text-primary")}>{time(current.median)}</td>
                <td className={cn(NUM, "text-muted")}>{time(current.average)}</td>
                <td className={cn(NUM, "text-muted")}>{time(current.p90)}</td>
                <td className="px-2 py-1.5 text-right">
                  <Trend current={current} previous={previous} />
                </td>
                <td className={cn(NUM, "text-muted")}>{count(current.n)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function longestStage(row: PrFlowRow): PrStage | null {
  let best: PrStage | null = null;
  for (const s of PR_STAGES) {
    if ((row.stages[s] ?? 0) > (best ? row.stages[best]! : 0)) best = s;
  }
  return best;
}

function StageBar({ row, color }: { row: PrFlowRow; color: (key: string) => string }) {
  const parts = PR_STAGES.filter((s) => (row.stages[s] ?? 0) > 0);
  return (
    <span
      className="flex h-2 w-full min-w-[120px] gap-px overflow-hidden rounded-sm"
      title={parts.map((s) => `${PR_STAGE_LABELS[s]}: ${time(row.stages[s])}`).join("\n")}
    >
      {parts.map((s) => (
        <span key={s} style={{ background: color(s), flexGrow: row.stages[s]!, flexBasis: 0 }} />
      ))}
    </span>
  );
}

function SlowestTable({
  rows,
  color,
  project,
}: {
  rows: PrFlowRow[];
  color: (key: string) => string;
  project: (id: string | null) => string;
}) {
  if (!rows.length) {
    return <p className="px-2 py-3 text-xs text-muted">No pull requests merged in this window.</p>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="text-2xs text-muted">
            <th className={cn(TH, "text-left")}>Pull request</th>
            <th className={cn(TH, "text-left")}>Project</th>
            <th className={cn(TH, "text-right")}>Start to merge</th>
            <th className={cn(TH, "w-[22%] text-left")}>Stages</th>
            <th className={cn(TH, "text-left")}>Longest stage</th>
            <th className={cn(TH, "text-right")}>Merged</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const longest = longestStage(r);
            return (
              <tr key={r.key} className="border-t border-line-soft">
                <td className="max-w-[320px] px-2 py-1.5">
                  <a
                    href={r.url}
                    target="_blank"
                    rel="noreferrer"
                    className="block truncate text-secondary hover:text-primary hover:underline"
                    title={r.title}
                  >
                    #{r.number} {r.title}
                  </a>
                </td>
                <td className="px-2 py-1.5 text-muted">{project(r.projectId)}</td>
                <td className={cn(NUM, "text-primary")}>{time(r.totalMs)}</td>
                <td className="px-2 py-1.5">
                  <StageBar row={r} color={color} />
                </td>
                <td className="px-2 py-1.5 text-muted">
                  {longest ? `${PR_STAGE_LABELS[longest]}, ${time(r.stages[longest])}` : "—"}
                </td>
                <td className="px-2 py-1.5 text-right text-muted">{ago(r.mergedAt)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* ----------------------------------------------------------------- subpage */

export function PrFlowMetrics() {
  const s = usePrFlow(
    useShallow((v) => ({
      report: v.report,
      filter: v.filter,
      rangeId: v.rangeId,
      stat: v.stat,
      bucket: v.bucket,
      chart: v.chart,
      split: v.split,
      coarsened: v.coarsened,
      loading: v.loading,
      refetching: v.refetching,
      error: v.error,
      setRange: v.setRange,
      setStat: v.setStat,
      setBucket: v.setBucket,
      setChart: v.setChart,
      setSplit: v.setSplit,
      toggleFilter: v.toggleFilter,
      clearFilter: v.clearFilter,
      loadIfStale: v.loadIfStale,
      cancel: v.cancel,
    })),
  );
  const { report, split, stat, chart } = s;
  const projects = useProjects((v) => v.projects);
  const palette = useChartPalette();

  useEffect(() => {
    void s.loadIfStale();
    return s.cancel;
    // One load on mount; every control re-queries itself (see the store).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Fixed slots: a stage keeps its colour in the chart, the table and the bars
  // whatever is slowest this week.
  const color = useMemo(
    () => (key: string) => palette.series[Math.max(0, PR_STAGES.indexOf(key as PrStage))]!,
    [palette],
  );
  const projectName = useMemo(
    () => (id: string | null) => (id ? (projects.find((p) => p.id === id)?.name ?? id) : "(none)"),
    [projects],
  );
  const facetLabel = useMemo<DimLabeller<"projectId">>(
    () => (_dim, key) => projectName(key),
    [projectName],
  );
  const facets = useMemo(() => ({ projectId: report?.projects ?? [] }), [report]);

  const data = useMemo(() => {
    if (!report?.buckets.length) return null;
    const series =
      split === "total"
        ? [
            {
              key: TOTAL_KEY,
              label: seriesLabel(TOTAL_KEY),
              total: report.summary.total[stat] ?? 0,
              values: report.totals,
            },
          ]
        : report.stages.flatMap(({ stage, values }) => {
            // A stage nobody recorded is left out: its legend would say "0s".
            const total = report.summary.stages[stage].current[stat];
            return total === null ? [] : [{ key: stage, label: PR_STAGE_LABELS[stage], total, values }];
          });
    return { buckets: report.buckets, bucket: report.bucket, series };
  }, [report, split, stat]);

  const sum = report?.summary;
  const totalTrend = sum ? trend(sum.total, sum.previousTotal) : null;
  const pace = report ? throughput(report) : null;
  const openTrend = sum ? trend(sum.toOpen, sum.previousToOpen) : null;
  const versus = (t: ReturnType<typeof trend>) =>
    t ? (t.notable ? `${t.text} than the period before` : "About the same as the period before") : undefined;

  return (
    <MetricsPage
      toolbar={
        <FacetRow
          rangeId={s.rangeId}
          setRange={s.setRange}
          dims={DIMS}
          dimLabels={DIM_LABELS}
          facets={facets}
          filter={s.filter}
          toggle={s.toggleFilter}
          clear={s.clearFilter}
          label={facetLabel}
        />
      }
      error={s.error}
      loading={s.loading}
      refetching={s.refetching}
    >
      {!!report?.pending && (
        <p className="rounded-lg border border-line bg-panel px-3 py-2 text-xs text-muted">
          Still measuring {count(report.pending)} older pull requests. Reload to see them as they
          come in.
        </p>
      )}
      {!!report?.unanswered && (
        <p className="rounded-lg border border-line bg-panel px-3 py-2 text-xs text-muted">
          GitHub gave no answer for {count(report.unanswered)} pull requests, so they are missing
          here. Dispatch keeps trying.
        </p>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <Hero
          label="Median time from start to merge"
          value={time(sum?.total.median ?? null)}
          hint={versus(totalTrend) ?? "From the work starting to the PR merging, waits included"}
        />
        <StatTile label="Average" value={time(sum?.total.average ?? null)} />
        <StatTile label="90th percentile" value={time(sum?.total.p90 ?? null)} />
        <StatTile
          label="Median time to open a PR"
          value={time(sum?.toOpen.median ?? null)}
          hint={versus(openTrend)}
        />
        <StatTile
          label="PRs merged"
          value={count(sum?.merged ?? 0)}
          hint={sum?.previousMerged ? `${count(sum.previousMerged)} in the period before` : undefined}
        />
        <StatTile
          label={`Merged per ${pace?.unit ?? "week"}`}
          value={pace ? oneDecimal.format(pace.rate) : "—"}
          hint={
            pace?.change == null
              ? undefined
              : Math.abs(pace.change) < 0.05
                ? "About the same as the period before"
                : `${percent.format(Math.abs(pace.change))} ${pace.change > 0 ? "more" : "fewer"} than the period before`
          }
        />
      </div>

      <ChartCard
        controls={
          <>
            <Select
              options={SPLITS}
              value={split}
              onChange={(v) => s.setSplit(v as PrFlowSplit)}
              label="Show"
              width={180}
            />
            <Select
              options={STATS.map((v) => ({ value: v, label: PR_FLOW_STAT_LABELS[v] }))}
              value={stat}
              onChange={(v) => s.setStat(v as PrFlowStat)}
              label="Measure"
              width={190}
            />
            <Select
              options={KINDS.map((k) => ({ value: k, label: CHART_KIND_LABELS[k] }))}
              value={chart}
              onChange={(v) => s.setChart(v as ChartKind)}
              label="Chart"
              width={180}
            />
            <Select
              options={BUCKET_OPTIONS}
              value={s.bucket}
              onChange={(v) => s.setBucket(v as typeof s.bucket)}
              label="Bucket"
              width={150}
            />
          </>
        }
        note="By the date each PR merged"
        legend={
          <ChartLegend entries={data?.series ?? []} label={seriesLabel} format={formatDuration} color={color} />
        }
        caption={
          <>
            <CoarseNote coarsened={s.coarsened} bars={isBarChart(chart)} />
            {chart === "stacked-bar" && split === "stage" && stat !== "average" && (
              <p className="mt-2 text-2xs text-faint">
                Only averages add up. The height of these bars is not the time from start to merge.
              </p>
            )}
          </>
        }
      >
        <MetricsChart
          kind={chart}
          time={data}
          share={null}
          label={seriesLabel}
          format={formatDuration}
          formatTick={axisDuration}
          ticker={durationTicks}
          color={color}
          height={300}
        />
      </ChartCard>

      {report && (
        <>
          <ThroughputCard report={report} color={palette.series[0]!} />
          <Card title="Where the time goes" icon={<Hourglass />}>
            <div className="p-1">
              <StageTable report={report} color={color} />
            </div>
          </Card>
          <Card title="Slowest pull requests" icon={<GitPullRequest />}>
            <div className="p-1">
              <SlowestTable rows={report.slowest} color={color} project={projectName} />
            </div>
          </Card>
        </>
      )}
    </MetricsPage>
  );
}
