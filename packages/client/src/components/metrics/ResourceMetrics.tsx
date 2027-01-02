/**
 * The Resources subpage: what Dispatch costs this machine, and whose doing it is.
 *
 * ONE PAGE AT THREE DEPTHS. Everything, one project, then one chat, and from a
 * chat to one of its processes. Each depth leads with the same pair of charts
 * over the same range, so going down is narrowing one question and the trail at
 * the top is the way back.
 *
 * TWO SOURCES. "Now" is the live process table (`stores/resources`); everything
 * else is recorded history (`stores/resource-usage`). A heading that means now
 * says so, because the two can disagree: a chat idle at this second may be the
 * week's most expensive.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { stripTitleMarks } from "@dispatch/shared";
import { useResources } from "../../stores/resources.js";
import {
  CHART_GROUPS,
  USAGE_RANGES,
  splitAt,
  useResourceUsage,
  type UsagePath,
  type UsageSplit,
} from "../../stores/resource-usage.js";
import { useChats } from "../../stores/chats.js";
import { useProjects } from "../../stores/projects.js";
import type { UsageGroup, UsageReport } from "@dispatch/shared";
import { Button } from "../ui/Button.js";
import { IconButton } from "../ui/IconButton.js";
import { SegmentedControl } from "../ui/SegmentedControl.js";
import { Select } from "../ui/Select.js";
import { Card, MetricsPage, StatTile } from "./chrome.js";
import { formatDuration } from "./duration.js";
import { useChartPalette } from "./palette.js";
import { ChatUsage, processRows } from "./resources/ChatUsage.js";
import { NowCards } from "./resources/NowCards.js";
import { ParkedCard, type ParkedChat } from "./resources/ParkedCard.js";
import { ProcessUsage } from "./resources/ProcessUsage.js";
import { RankTable } from "./resources/RankTable.js";
import { UnassignedCard, memoryText } from "./resources/UnassignedCard.js";
import type { ChartGroup } from "./resources/UsageChart.js";
import { UsageCharts } from "./resources/UsageCharts.js";
import {
  PARKED_NOTABLE_PCT,
  ROLE_LABEL,
  ROLE_ORDER,
  assignSlots,
  busiest,
  chatAverages,
  correctedReading,
  formatCores,
  isParked,
  liveByChat,
  type RankRow,
} from "./resources/usage-shape.js";

const SPLITS: { value: UsageSplit; label: string }[] = [
  { value: "project", label: "Project" },
  { value: "chat", label: "Chat" },
  { value: "role", label: "Kind of process" },
];

/** Processes no chat owns come back as a group with no project and no chat. */
const isUnowned = (g: UsageGroup) => !g.projectId && !g.chatId;

export function ResourceMetrics() {
  const { rangeId, picked, path, reports, loading, refetching, error, setRange, setSplit, go } = useResourceUsage(
    useShallow((s) => ({
      rangeId: s.rangeId,
      picked: s.split,
      path: s.path,
      reports: s.reports,
      loading: s.loading,
      refetching: s.refetching,
      error: s.error,
      setRange: s.setRange,
      setSplit: s.setSplit,
      go: s.go,
    })),
  );
  const split = splitAt(path, picked);
  const snapshot = useResources((s) => s.snapshot);
  const raw = useResources((s) => s.processes);
  const reading = useMemo(() => raw && correctedReading(raw), [raw]);
  const chats = useChats((s) => s.byId);
  const projects = useProjects((s) => s.projects);
  const palette = useChartPalette();
  const [ranked, setRanked] = useState<"project" | "chat">("project");

  // Everything that costs the server anything runs exactly while this is mounted.
  useEffect(() => {
    const stops = [
      useResources.getState().subscribeSnapshot(),
      useResources.getState().subscribeProcesses(),
      useResourceUsage.getState().subscribe(),
    ];
    return () => stops.forEach((stop) => stop());
  }, []);

  const live = useMemo(() => liveByChat(reading?.owned ?? []), [reading]);
  const memory = useMemo(() => memoryText(reading?.memory ?? "private"), [reading?.memory]);

  /* names: the live stores first, then what the server called it, then the id */
  const labels = useMemo(() => {
    const out = new Map<string, string>();
    for (const r of [reports.project, reports.chat, reports.role]) {
      for (const g of r?.groups ?? []) if (g.label) out.set(g.key, g.label);
    }
    return out;
  }, [reports]);
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? labels.get(id) ?? id;
  const chatName = (id: string) =>
    chats[id] ? stripTitleMarks(chats[id].title) : stripTitleMarks(labels.get(id) ?? `Chat ${id.slice(0, 8)}`);
  const groupName = (g: UsageGroup) =>
    isUnowned(g)
      ? "Not part of any chat"
      : g.chatId
        ? chatName(g.chatId)
        : projectName(g.projectId!);

  /* colours: a fixed slot for a kind, a kept slot for a project or a chat */
  const slots = useRef(new Map<string, Map<string, number>>());
  const roleGroups = useMemo<ChartGroup[]>(() => {
    const present = new Set(reports.role?.groups.map((g) => g.role ?? g.key));
    return ROLE_ORDER.flatMap((role, i) =>
      present.has(role)
        ? [{ key: role, label: ROLE_LABEL[role], color: role === "other" ? palette.other : palette.series[i]! }]
        : [],
    );
  }, [reports.role, palette]);

  const chartReport: UsageReport | undefined =
    split === "role" ? reports.role : split === "chat" ? (reports.topChats ?? reports.chat) : reports.project;
  const entityGroups = useMemo<ChartGroup[]>(() => {
    if (split === "role" || !chartReport) return [];
    const scope = `${split}:${path.projectId ?? ""}`;
    const keys = [...chartReport.groups]
      .filter((g) => !isUnowned(g))
      .sort((a, b) => b.totals.coreMs - a.totals.coreMs)
      .map((g) => g.key);
    const next = assignSlots(slots.current.get(scope) ?? new Map(), keys, CHART_GROUPS);
    slots.current.set(scope, next);
    const byKey = new Map(chartReport.groups.map((g) => [g.key, g]));
    const named = [...next]
      .sort(([, a], [, b]) => a - b)
      .map(([key, slot]) => ({ key, label: groupName(byKey.get(key)!), color: palette.series[slot]! }));
    // Dispatch's own overhead always has the same colour, whoever else is listed.
    const own = chartReport.groups.find(isUnowned);
    return own ? [...named, { key: own.key, label: groupName(own), color: palette.series[6]! }] : named;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- groupName reads only these
  }, [chartReport, split, path.projectId, palette, chats, projects, labels]);

  const range = USAGE_RANGES.find((r) => r.id === rangeId)!;
  const any = reports.role ?? reports.chat ?? reports.project;

  /* ---------------------------------------------------------- the trail */

  // The report as well, because only each project's newest chats are loaded.
  const projectOf = (chatId: string) =>
    chats[chatId]?.projectId ?? reports.chat?.groups.find((g) => g.chatId === chatId)?.projectId;
  const crumbs: { label: string; path: UsagePath }[] = [{ label: "Everything", path: {} }];
  if (path.projectId) crumbs.push({ label: projectName(path.projectId), path: { projectId: path.projectId } });
  if (path.chatId) {
    crumbs.push({ label: chatName(path.chatId), path: { projectId: path.projectId, chatId: path.chatId } });
  }
  const rows = useMemo(
    () =>
      path.chatId
        ? processRows(reading?.owned.filter((p) => p.chatId === path.chatId) ?? [], reports.process?.groups ?? [])
        : [],
    [path.chatId, reading, reports.process],
  );
  const proc = path.processId ? rows.find((r) => r.id === path.processId) : undefined;
  if (path.processId) crumbs.push({ label: proc?.name ?? "Process", path });
  const openChatUsage = (chatId: string) =>
    go({ projectId: projectOf(chatId) ?? path.projectId, chatId });

  const toolbar = (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl
          segments={USAGE_RANGES.map((r) => ({ value: r.id, label: r.label }))}
          value={rangeId}
          onChange={setRange}
        />
        {!path.chatId && (
          <Select
            label="Split by"
            options={path.projectId ? SPLITS.slice(1) : SPLITS}
            value={split}
            onChange={setSplit}
          />
        )}
      </div>
      {crumbs.length > 1 && (
        <nav aria-label="Where you are" className="flex min-w-0 items-center gap-1">
          <IconButton tip="Back" onClick={() => go(crumbs[crumbs.length - 2]!.path)} className="shrink-0">
            <ArrowLeft />
          </IconButton>
          {crumbs.map((c, i) =>
            i === crumbs.length - 1 ? (
              <span key={i} aria-current="page" className="min-w-0 truncate text-sm font-semibold text-primary">
                {c.label}
              </span>
            ) : (
              <span key={i} className="flex min-w-0 shrink items-center gap-1 max-sm:last-of-type:hidden">
                <Button variant="link" onClick={() => go(c.path)} className="min-w-0">
                  <span className="truncate">{c.label}</span>
                </Button>
                <ChevronRight className="size-3 shrink-0 text-faint" />
              </span>
            ),
          )}
        </nav>
      )}
    </div>
  );

  /* ---------------------------------------------------------- one chat */

  let body;
  if (path.chatId) {
    if (path.processId) {
      body = proc && reports.process ? (
        <ProcessUsage row={proc} report={reports.process} memory={memory} />
      ) : (
        <p className="py-10 text-center text-xs text-muted">This process isn't in this range. Try a longer one.</p>
      );
    } else if (reports.role && reports.process) {
      body = (
        <ChatUsage
          chatId={path.chatId}
          status={chats[path.chatId]?.status}
          live={live.get(path.chatId)}
          totals={reports.chat?.groups[0]?.totals}
          roles={reports.role}
          processes={reports.process}
          roleGroups={roleGroups}
          memory={memory}
          openProcess={(processId) => go({ ...path, processId })}
        />
      );
    }
  } else {
    const inScope = (chatId: string) => !path.projectId || projectOf(chatId) === path.projectId;
    const parked: ParkedChat[] = [...live]
      .filter(([id, use]) => inScope(id) && isParked(chats[id]?.status) && (use.cpuPct ?? 0) >= PARKED_NOTABLE_PCT)
      .sort(([, a], [, b]) => (b.cpuPct ?? 0) - (a.cpuPct ?? 0))
      .map(([chatId, use]) => ({
        chatId,
        use,
        title: chatName(chatId),
        status: chats[chatId]?.status,
        project: path.projectId ? undefined : projectOf(chatId) && projectName(projectOf(chatId)!),
      }));
    const averages = chatAverages(reports.chat?.groups ?? []);
    const total = reports.project ?? reports.role;
    const top = total ? busiest(total, "cores") : null;
    const showProjects = !path.projectId && ranked === "project";
    const rankReport = showProjects ? reports.project : reports.chat;
    const liveProjects = new Map<string, { cpuPct: number | null; memBytes: number }>();
    for (const [id, use] of live) {
      const pid = projectOf(id);
      if (!pid) continue;
      const sum = liveProjects.get(pid) ?? { cpuPct: null, memBytes: 0 };
      if (use.cpuPct !== null) sum.cpuPct = (sum.cpuPct ?? 0) + use.cpuPct;
      sum.memBytes += use.memBytes;
      liveProjects.set(pid, sum);
    }
    const byKey = new Map(rankReport?.groups.map((g) => [g.key, g]));
    const rankRows: RankRow[] = [...byKey.values()]
      .filter((g) => !isUnowned(g))
      .map((group) => ({
        group,
        live: (group.chatId ? live.get(group.chatId) : liveProjects.get(group.projectId!)) ?? null,
      }));
    const colors = new Map((split === ranked || path.projectId ? entityGroups : []).map((g) => [g.key, g.color]));

    body = (
      <>
        {reading && <ParkedCard chats={parked} open={openChatUsage} />}
        {!path.projectId && snapshot && <NowCards snapshot={snapshot} />}

        {any && any.recordedSince === null ? (
          <div className="rounded-lg border border-line bg-panel px-4 py-8 text-center">
            <p className="text-sm font-medium text-primary">No history yet</p>
            <p className="mx-auto mt-1 max-w-md text-xs text-muted">
              Dispatch records CPU and memory while it runs. Graphs and rankings start with the first
              reading, within a minute or so. The live figures on this page already work.
            </p>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <StatTile
                label="Average per chat"
                value={averages.coreMsPerChat === null ? "—" : formatDuration(averages.coreMsPerChat)}
                hint={`of core time, over ${averages.chats} chats`}
              />
              <StatTile
                label="Average load of a chat"
                value={averages.coresPerChat === null ? "—" : `${formatCores(averages.coresPerChat)} cores`}
                hint="while it had processes"
              />
              <StatTile
                label="Used while parked"
                value={averages.coreMs ? `${Math.round((100 * averages.parkedCoreMs) / averages.coreMs)}%` : "—"}
                hint={`${formatDuration(averages.parkedCoreMs)} of ${formatDuration(averages.coreMs)} core time`}
              />
              <StatTile
                // A point on the chart is an average, so this is not the Peak below,
                // which is a single minute.
                label={total ? `Busiest ${formatDuration(total.bucketMs)}` : "Busiest"}
                value={top ? `${formatCores(top.value)} cores` : "—"}
                hint={
                  top
                    ? `on average, from ${new Date(top.t).toLocaleString(undefined, {
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      })}`
                    : undefined
                }
              />
            </div>

            {chartReport && (
              <UsageCharts
                // Re-made per level so the machine line goes back to that level's default.
                key={path.projectId ?? ""}
                report={chartReport}
                whole={split === "chat" && reports.topChats ? (total ?? null) : null}
                groups={split === "role" ? roleGroups : entityGroups}
                machineDefault={!path.projectId}
              />
            )}

            <Card
              controls={
                path.projectId ? (
                  <span className="text-2xs font-medium text-muted">Chats</span>
                ) : (
                  <SegmentedControl
                    segments={[
                      { value: "project", label: "Projects" },
                      { value: "chat", label: "Chats" },
                    ]}
                    value={ranked}
                    onChange={setRanked}
                  />
                )
              }
              note={`Over ${range.long}, except Now`}
            >
              <RankTable
                // A new list starts from its top again.
                key={showProjects ? "projects" : `chats:${path.projectId ?? ""}`}
                rows={rankRows}
                name={(key) => groupName(byKey.get(key)!)}
                detail={
                  showProjects
                    ? undefined
                    : (key) => {
                        const g = byKey.get(key)!;
                        const status = chats[g.chatId!]?.status;
                        return [
                          path.projectId || !projectOf(g.chatId!) ? null : projectName(projectOf(g.chatId!)!),
                          status && live.has(g.chatId!) && isParked(status) ? "parked" : null,
                        ]
                          .filter(Boolean)
                          .join(" · ");
                      }
                }
                color={(key) => colors.get(key)}
                open={(key) => {
                  const g = byKey.get(key)!;
                  return () => (g.chatId ? openChatUsage(g.chatId) : go({ projectId: g.projectId }));
                }}
              />
            </Card>
          </>
        )}

        {!path.projectId && reading && reading.unowned.length > 0 && (
          <UnassignedCard procs={reading.unowned} memory={memory} />
        )}
      </>
    );
  }

  return (
    <MetricsPage toolbar={toolbar} error={error} loading={loading} refetching={refetching}>
      {body}
      <p className="px-1 text-2xs leading-relaxed text-faint">
        CPU is in cores: 1.0 is one core fully busy. Core time adds that up, so two cores for an hour is 2h.
        Averages cover only the time a chat or project had processes running. Parked means no turn was running;
        the 10 seconds or so on either side of a turn count as part of it.
        {reading?.memory === "resident" &&
          " Memory here is estimated (≈), because this system counts memory shared between processes more than once."}
      </p>
    </MetricsPage>
  );
}
