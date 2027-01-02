/** One process: its own graphs, and what Dispatch knows about it. */
import type { ReactNode } from "react";
import type { UsageReport } from "@dispatch/shared";
import { relTime } from "../../../lib/format.js";
import { Card, StatTile } from "../chrome.js";
import { formatDuration } from "../duration.js";
import { useChartPalette } from "../palette.js";
import type { ProcessRow } from "./ChatUsage.js";
import { StopButton, stopProcesses } from "./stop.js";
import { UsageCharts } from "./UsageCharts.js";
import { ROLE_LABEL, formatCores, matchReason } from "./usage-shape.js";
import { useMemo } from "react";

const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

export function ProcessUsage({
  row,
  report,
  memory,
}: {
  row: ProcessRow;
  report: UsageReport;
  memory: (n: number) => string;
}) {
  const palette = useChartPalette();
  const { live, past } = row;
  const started = live?.startedAt ?? past?.startedAt;
  const only = useMemo<UsageReport>(() => ({ ...report, groups: past ? [past] : [] }), [report, past]);
  const groups = useMemo(
    () => (past ? [{ key: past.key, label: row.name, color: palette.series[0]! }] : []),
    [past, row.name, palette],
  );
  const t = past?.totals;
  const facts: [string, ReactNode][] = [
    ["Part of", row.label ? `${ROLE_LABEL[row.role]}, ${row.label}` : ROLE_LABEL[row.role]],
    [
      "Started",
      started === undefined ? "This system doesn't say" : `${when.format(new Date(started))}, ${relTime(started)}`,
    ],
    ...(!live && past?.endedAt
      ? [["Ended", `${when.format(new Date(past.endedAt))}, ${relTime(past.endedAt)}`] as [string, ReactNode]]
      : []),
    ...(live
      ? ([
          ["Why it's this chat's", matchReason(live)],
          ["Process ID", `${live.pid}, started by ${live.ppid}`],
          ...(live.windowed ? [["Window", "It has a window open, so Dispatch won't stop it. Close the window instead."]] : []),
        ] as [string, ReactNode][])
      : []),
  ];

  return (
    <>
      <div className="flex items-center gap-2">
        <span className="text-xs text-muted">{live ? "Running" : "No longer running"}</span>
        <div className="flex-1" />
        {live && !live.windowed && <StopButton run={() => stopProcesses([row.id])}>Stop process</StopButton>}
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        <StatTile
          label="Now"
          value={live ? `${live.cpuPct === null ? "—" : formatCores(live.cpuPct / 100)} cores` : "—"}
        />
        <StatTile label="Average" value={t ? `${formatCores(t.avgCores)} cores` : "—"} hint="while it was running" />
        <StatTile
          label="Peak"
          value={t ? `${formatCores(t.peakCores)} cores` : "—"}
          hint={t?.peakCoresAt ? relTime(t.peakCoresAt) : undefined}
        />
        <StatTile label="Core time" value={t ? formatDuration(t.coreMs) : "—"} hint="in this range" />
        <StatTile
          label={live ? "Memory now" : "Peak memory"}
          value={live ? memory(live.memBytes) : t ? memory(t.peakMemBytes) : "—"}
        />
      </div>
      {past ? (
        <UsageCharts report={only} groups={groups} />
      ) : (
        <p className="rounded-lg border border-line bg-panel px-3 py-8 text-center text-xs text-muted">
          {report.omitted
            ? "This range has too many processes to graph them all, and this one used too little to be included. Try a shorter range."
            : "Nothing recorded for this process yet. Its graph starts with the next reading."}
        </p>
      )}
      <Card title="About this process">
        <dl className="grid gap-x-4 gap-y-1.5 px-3 py-2.5 text-xs sm:grid-cols-[9rem_1fr]">
          {facts.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted max-sm:-mb-1 max-sm:text-2xs">{k}</dt>
              <dd className="min-w-0 break-words text-primary">{v}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </>
  );
}
