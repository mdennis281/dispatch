/**
 * CPU or memory over time, stacked by whatever the page is split by, with the
 * whole machine drawn over it as a line.
 *
 * Not `MetricsChart`: that one plots UTC buckets of an hour or wider and treats a
 * missing value as "nothing happened". Here a missing bucket means Dispatch was
 * not recording, so it has to show as a hole, and "Live" needs a clock.
 */
import { memo, useMemo } from "react";
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { UsageReport } from "@dispatch/shared";
import { bytes } from "../../../lib/format.js";
import { Readout, type TooltipRow } from "../MetricsChart.js";
import { useChartPalette } from "../palette.js";
import {
  MACHINE_KEY,
  REST_KEY,
  chartRows,
  formatCores,
  loneReadings,
  niceTicks,
  timeTick,
  timeTicks,
  type UsageMeasure,
} from "./usage-shape.js";

export interface ChartGroup {
  key: string;
  label: string;
  color: string;
}

const stamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export const UsageChart = memo(function UsageChart({
  report,
  whole,
  groups,
  measure,
  machine,
  height = 200,
}: {
  report: UsageReport;
  /** What `report` is a part of, when it holds only the busiest groups. */
  whole?: UsageReport | null;
  /** The groups to draw by name, bottom of the stack first. */
  groups: readonly ChartGroup[];
  measure: UsageMeasure;
  /** Draw the whole machine as well. */
  machine: boolean;
  height?: number;
}) {
  const palette = useChartPalette();
  const rows = useMemo(
    () => chartRows(report, measure, groups.map((g) => g.key), whole),
    [report, whole, groups, measure],
  );
  const hasRest = rows.some((r) => (r[REST_KEY] ?? 0) > (measure === "cores" ? 0.005 : 1024 ** 2));
  const drawn = useMemo(
    () => (hasRest ? [...groups, { key: REST_KEY, label: "Everything else here", color: palette.other }] : groups),
    [groups, hasRest, palette.other],
  );
  const ticks = useMemo(() => {
    const max = rows.reduce((m, r) => {
      const stack = drawn.reduce((n, g) => n + (r[g.key] ?? 0), 0);
      return Math.max(m, stack, machine ? (r[MACHINE_KEY] ?? 0) : 0);
    }, 0);
    return niceTicks(max, measure);
  }, [rows, drawn, machine, measure]);
  const format = measure === "cores" ? (n: number) => `${formatCores(n)} cores` : bytes;
  const tick = useMemo(() => timeTick(report.to - report.from), [report.from, report.to]);
  const times = useMemo(() => timeTicks(report.from, report.to), [report.from, report.to]);

  const lone = useMemo(() => loneReadings(rows), [rows]);
  const loneDot = (color: string) =>
    lone.size > 0 &&
    (({ cx, cy, payload }: { cx?: number; cy?: number; payload?: { t: number } }) =>
      payload && cx !== undefined && cy !== undefined && lone.has(payload.t) ? (
        <circle key={payload.t} cx={cx} cy={cy} r={3} fill={color} />
      ) : (
        <g key={payload?.t} />
      ));

  const axis = {
    stroke: palette.grid,
    tick: { fill: palette.ink, fontSize: 11 },
    tickLine: false,
    axisLine: false,
  } as const;

  return (
    <div style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        {/* One sync id for the page, so pointing at a CPU spike reads the memory
            chart at the same moment. */}
        <ComposedChart data={rows} syncId="resource-usage" margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke={palette.grid} strokeWidth={1} vertical={false} />
          <XAxis
            dataKey="t"
            type="number"
            scale="time"
            // The range asked for, not the readings that exist: history that
            // starts halfway must look like half a chart.
            domain={[report.from, report.to]}
            ticks={times}
            tickFormatter={tick}
            minTickGap={16}
            {...axis}
          />
          <YAxis
            ticks={ticks}
            domain={[0, ticks[ticks.length - 1]!]}
            width={measure === "cores" ? 32 : 52}
            tickFormatter={(v) => (measure === "cores" ? String(v) : v === 0 ? "0" : bytes(Number(v)))}
            {...axis}
          />
          <Tooltip
            cursor={{ stroke: palette.ink, strokeWidth: 1 }}
            isAnimationActive={false}
            wrapperStyle={{ zIndex: 10 }}
            content={({ active, payload, label: t }) => {
              const row = payload?.[0]?.payload as (typeof rows)[number] | undefined;
              if (!active || !row || row[MACHINE_KEY] === undefined) return null;
              const list: TooltipRow[] = drawn
                .filter((g) => (row[g.key] ?? 0) > 0)
                .sort((a, b) => row[b.key]! - row[a.key]!)
                .map((g) => ({ ...g, value: format(row[g.key]!) }));
              if (machine) {
                list.push({
                  key: MACHINE_KEY,
                  label: "Whole machine",
                  color: palette.ink,
                  value: format(row[MACHINE_KEY]),
                });
              }
              const total = drawn.reduce((n, g) => n + (row[g.key] ?? 0), 0);
              return (
                <Readout
                  title={stamp.format(new Date(Number(t)))}
                  rows={list}
                  footer={drawn.length > 1 ? `Total shown: ${format(total)}` : undefined}
                />
              );
            }}
          />
          {drawn.map((g) => (
            <Area
              key={g.key}
              dataKey={g.key}
              stackId="use"
              type="linear"
              stroke={g.color}
              strokeWidth={1.5}
              fill={g.color}
              fillOpacity={drawn.length > 1 ? 0.35 : 0.14}
              isAnimationActive={false}
              dot={loneDot(g.color)}
              activeDot={{ r: 4, fill: g.color, stroke: palette.surface, strokeWidth: 2 }}
            />
          ))}
          {machine && (
            <Line
              dataKey={MACHINE_KEY}
              type="linear"
              stroke={palette.ink}
              strokeWidth={1.5}
              isAnimationActive={false}
              dot={loneDot(palette.ink)}
              activeDot={{ r: 4, fill: palette.ink, stroke: palette.surface, strokeWidth: 2 }}
            />
          )}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
});

/** Names every colour once, for the pair of charts above it. */
export function UsageLegend({
  groups,
  rest,
  machine,
}: {
  groups: readonly ChartGroup[];
  rest: boolean;
  machine: boolean;
}) {
  const palette = useChartPalette();
  const entries = [
    ...groups,
    ...(rest ? [{ key: REST_KEY, label: "Everything else here", color: palette.other }] : []),
  ];
  if (entries.length + (machine ? 1 : 0) < 2) return null;
  return (
    <ul className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {entries.map((e) => (
        <li key={e.key} className="flex min-w-0 items-center gap-1.5">
          <span aria-hidden className="size-2 shrink-0 rounded-sm" style={{ background: e.color }} />
          <span className="max-w-[200px] truncate text-2xs text-secondary">{e.label}</span>
        </li>
      ))}
      {machine && (
        <li className="flex items-center gap-1.5">
          <span aria-hidden className="h-0.5 w-3 shrink-0 rounded-full" style={{ background: palette.ink }} />
          <span className="text-2xs text-secondary">Whole machine</span>
        </li>
      )}
    </ul>
  );
}
