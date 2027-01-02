/** One chat: what it used, and every process it had, grouped by what they are. */
import { useMemo, useState } from "react";
import { ChevronRight, ExternalLink } from "lucide-react";
import type { ChatStatus, OwnedProcess, ProcessRole } from "@dispatch/shared";
import type { UsageGroup, UsageReport, UsageTotals } from "@dispatch/shared";
import { relTime } from "../../../lib/format.js";
import { cn } from "../../../lib/cn.js";
import { useChats } from "../../../stores/chats.js";
import { openChat } from "../../../stores/navigation.js";
import { useDisplayStatus } from "../../../stores/scheduler.js";
import { Button } from "../../ui/Button.js";
import { RowButton } from "../../ui/RowButton.js";
import { statusMeta } from "../../ui/StatusDot.js";
import { Card, StatTile } from "../chrome.js";
import { formatDuration } from "../duration.js";
import { StopButton, StopIcon, plural, stopChat, stopProcesses } from "./stop.js";
import { Trend } from "./Trend.js";
import { UsageCharts } from "./UsageCharts.js";
import type { ChartGroup } from "./UsageChart.js";
import { ROLE_LABEL, ROLE_ORDER, formatCores, isParked, type LiveUse } from "./usage-shape.js";

/** A process the chat has, had, or both. */
export interface ProcessRow {
  id: string;
  name: string;
  role: ProcessRole;
  label?: string;
  live?: OwnedProcess;
  past?: UsageGroup;
}

export function processRows(live: readonly OwnedProcess[], past: readonly UsageGroup[]): ProcessRow[] {
  const rows = new Map<string, ProcessRow>();
  for (const g of past) {
    const id = g.processId ?? g.key;
    rows.set(id, { id, name: g.label ?? "unknown", role: g.role ?? "other", label: g.part, past: g });
  }
  for (const p of live) {
    const had = rows.get(p.id);
    rows.set(p.id, {
      id: p.id,
      name: p.name ?? had?.name ?? "unknown",
      role: p.role,
      label: p.label ?? had?.label,
      live: p,
      past: had?.past,
    });
  }
  return [...rows.values()].sort(
    (a, b) =>
      (b.live?.cpuPct ?? -1) - (a.live?.cpuPct ?? -1) ||
      (b.past?.totals.coreMs ?? 0) - (a.past?.totals.coreMs ?? 0) ||
      a.id.localeCompare(b.id),
  );
}

const ENDED_SHOWN = 10;

export function ChatUsage({
  chatId,
  status,
  live,
  totals,
  roles,
  processes,
  roleGroups,
  memory,
  openProcess,
}: {
  chatId: string;
  status: ChatStatus | undefined;
  live: LiveUse | undefined;
  /** Over all its kinds together. Absent when nothing was recorded. */
  totals: UsageTotals | undefined;
  roles: UsageReport;
  processes: UsageReport;
  roleGroups: readonly ChartGroup[];
  memory: (n: number) => string;
  openProcess: (id: string) => void;
}) {
  const [allEnded, setAllEnded] = useState(false);
  const drawn = useDisplayStatus(chatId, useChats((s) => s.byId[chatId]?.projectId), status);
  const owned = live?.procs as OwnedProcess[] | undefined;
  const rows = useMemo(() => processRows(owned ?? [], processes.groups), [owned, processes]);
  const running = rows.filter((r) => r.live);
  const ended = rows.filter((r) => !r.live);
  const coreMs = totals?.coreMs ?? 0;
  const parkedMs = totals?.parkedCoreMs ?? 0;
  const parkedNow = isParked(status) && (live?.cpuPct ?? 0) > 0;

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted">{statusMeta(drawn).label}</span>
        <div className="flex-1" />
        <Button variant="subtle" leftIcon={<ExternalLink />} onClick={() => openChat(chatId)}>
          Open chat
        </Button>
        {running.length > 0 && (
          <StopButton run={() => stopChat(chatId)}>Stop all {running.length}</StopButton>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        <StatTile
          label="Now"
          value={live ? `${live.cpuPct === null ? "—" : formatCores(live.cpuPct / 100)} cores` : "Nothing running"}
          hint={parkedNow ? "with no turn running" : undefined}
        />
        <StatTile
          label="Average"
          value={totals ? `${formatCores(totals.avgCores)} cores` : "—"}
          hint="while it had processes"
        />
        <StatTile label="Core time" value={formatDuration(coreMs)} hint="in this range" />
        <StatTile
          label="Of that, while parked"
          value={formatDuration(parkedMs)}
          hint={coreMs ? `${Math.round((100 * parkedMs) / coreMs)}% of its core time` : undefined}
        />
        <StatTile label="Memory now" value={live ? memory(live.memBytes) : "—"} />
      </div>

      <UsageCharts report={roles} groups={roleGroups} />

      <Card
        title="Running now"
        note={running.length ? `${plural(running.length, "process")}. Click one for its own graphs` : undefined}
      >
        {running.length === 0 ? (
          <p className="px-3 py-4 text-center text-xs text-faint">This chat has no processes running.</p>
        ) : (
          <>
            <LineHeadings cpu="Cores" memory="Memory" stop />
            {ROLE_ORDER.map((role) => {
            const mine = running.filter((r) => r.role === role);
            if (!mine.length) return null;
            const cpu = mine.reduce((n, r) => n + (r.live!.cpuPct ?? 0), 0);
            return (
              <section key={role} className="border-t border-line-soft first:border-t-0">
                <div className="flex items-center gap-2 bg-panel-2/40 px-3 py-1">
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-sm"
                    style={{ background: roleGroups.find((g) => g.key === role)?.color }}
                  />
                  <h4 className="text-2xs font-medium text-secondary">{ROLE_LABEL[role]}</h4>
                  <span className="text-2xs text-faint">{mine.length}</span>
                  <span className="ml-auto text-2xs tabular-nums text-faint">{formatCores(cpu / 100)} cores</span>
                </div>
                {mine.map((r) => (
                  <ProcessLine key={r.id} row={r} memory={memory} open={() => openProcess(r.id)} />
                ))}
              </section>
            );
            })}
          </>
        )}
      </Card>

      {ended.length > 0 && (
        <Card title="Ended in this range" note={plural(ended.length, "process")}>
          <LineHeadings cpu="Core time" memory="Peak memory" />
          {(allEnded ? ended : ended.slice(0, ENDED_SHOWN)).map((r) => (
            <ProcessLine key={r.id} row={r} memory={memory} open={() => openProcess(r.id)} />
          ))}
          {processes.omitted !== undefined && (
            <p className="px-3 py-1.5 text-2xs text-faint">
              {plural(processes.omitted, "smaller process")} in this range not listed. Their use is in the totals above.
            </p>
          )}
          {ended.length > ENDED_SHOWN && (
            <div className="px-3 py-1.5">
              <Button variant="link" onClick={() => setAllEnded((v) => !v)}>
                {allEnded ? "Show fewer" : `Show all ${ended.length}`}
              </Button>
            </div>
          )}
        </Card>
      )}
    </>
  );
}

/** What the two figures on every line below are. Sized to sit over them. */
function LineHeadings({ cpu, memory, stop = false }: { cpu: string; memory: string; stop?: boolean }) {
  return (
    <div className={cn("flex items-center gap-2 py-1 text-right text-2xs text-faint", stop ? "pr-14" : "pr-7.5")}>
      <span className="flex-1" />
      <span className="w-16 shrink-0">{cpu}</span>
      <span className="w-16 shrink-0 whitespace-nowrap">{memory}</span>
    </div>
  );
}

function ProcessLine({
  row,
  memory,
  open,
}: {
  row: ProcessRow;
  memory: (n: number) => string;
  open: () => void;
}) {
  const { live, past } = row;
  const started = live?.startedAt ?? past?.startedAt;
  return (
    <div className="flex items-center pr-2 transition-colors hover:bg-active/40">
      <RowButton onClick={open} className="flex min-h-10 min-w-0 flex-1 items-center gap-2 py-1 pl-3 sm:min-h-8">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs text-primary">
            {row.label ?? row.name}
            {row.label && <span className="text-faint"> · {row.name}</span>}
          </span>
          {started !== undefined && (
            <span className="block text-2xs text-faint sm:hidden">started {relTime(started)}</span>
          )}
        </span>
        {started !== undefined && (
          <span className="w-28 shrink-0 truncate text-right text-2xs text-faint max-sm:hidden">
            started {relTime(started)}
          </span>
        )}
        {past && <Trend series={past.series} className="max-sm:!w-10" />}
        <span className={cn("w-16 shrink-0 text-right text-xs tabular-nums", live ? "text-primary" : "text-muted")}>
          {live
            ? live.cpuPct === null
              ? "—"
              : formatCores(live.cpuPct / 100)
            : formatDuration(past?.totals.coreMs ?? 0)}
        </span>
        <span className="w-16 shrink-0 text-right text-xs tabular-nums text-muted">
          {memory(live?.memBytes ?? past?.totals.peakMemBytes ?? 0)}
        </span>
        <ChevronRight className="size-3.5 shrink-0 text-faint" />
      </RowButton>
      {/* The server refuses one with a window open, so it isn't offered. The
          gap keeps the figures in line. */}
      {live &&
        (live.windowed ? (
          <span className="w-6 shrink-0" />
        ) : (
          <StopIcon tip={`Stop ${row.name}`} run={() => stopProcesses([row.id])} />
        ))}
    </div>
  );
}
