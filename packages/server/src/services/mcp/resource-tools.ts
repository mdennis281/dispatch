/**
 * `resource_usage` — what chats and projects cost this machine, now and over time —
 * and `stop_processes`, which ends some of it. Two tools, so that a read-only mode
 * can allow the one and refuse the other.
 *
 * Answers are text made to be read once: totals, then the biggest of each kind.
 * Every agent carries these two descriptions, and an answer stays in its context.
 */
import * as z from "zod";
import {
  type MemoryKind,
  type OwnedProcess,
  type TrackedProcess,
  type UsageGroup,
  type UsageQuery,
  type UsageReport,
  isoLocalTime,
} from "@dispatch/shared";
import type { AgentResources } from "../agent-resources.js";
import { formatDuration } from "../terminal-exit-notice.js";
import type { ManagerMcpContext } from "./manager-mcp.js";
import { combinedSignal, extraSignal, tool } from "./tool-kit.js";
import { textResult } from "./tool-result.js";

/** `stop` is bound to the calling chat, so there is no argument to name another with. */
export type ManagerMcpResources = Omit<AgentResources, "stop"> & {
  projectId?: string;
  stop(ids: readonly string[]): ReturnType<AgentResources["stop"]>;
};

const SCOPES = ["chat", "family", "project", "machine"] as const;
type Scope = (typeof SCOPES)[number];

/** As far back as anything is kept. */
const MAX_HOURS = 180 * 24;
const MAX_GROUPS = 8;
const MAX_PROCESSES = 12;
/** Of one chat, by id alone: what it would want to stop is often small and idle, so last. */
const MAX_IDS = 200;
const HOUR = 3_600_000;

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const when = (ms: number | null): string => (ms === null ? "?" : isoLocalTime(ms).slice(0, 16).replace("T", " "));

export function createResourceTools(ctx: ManagerMcpContext) {
  const resourceUsage = tool(
    "resource_usage",
    "CPU, memory and processes of this chat (default), another chat, a chat with its children, a project or the " +
      "whole machine: what is running now and, with `hours`, totals, peaks and rankings over that time.",
    {
      scope: z.enum(SCOPES).optional().describe("family = the chat and every chat under it."),
      id: z.string().optional().describe("Chat id, or project id for scope project. Default: this one."),
      hours: z.number().positive().max(MAX_HOURS).optional().describe("Also report the last this many hours."),
    },
    async (args, extra) => {
      const { resources } = ctx;
      if (!resources) return textResult("resource_usage is not available in this session.", true);
      const scope = args.scope ?? "chat";
      const id = args.id?.trim() || (scope === "project" ? resources.projectId : ctx.chatId);
      try {
        const target = await resolve(resources, scope, id);
        if (typeof target === "string") return textResult(target, true);
        const to = (ctx.now ?? Date.now)();
        const signal = combinedSignal(ctx.signal, extraSignal(extra));
        const [now, past] = await Promise.all([
          nowText(resources, target),
          args.hours ? pastText(resources, target, { from: to - args.hours * HOUR, to }, signal) : undefined,
        ]);
        return textResult([now, past].filter(Boolean).join("\n\n"));
      } catch (err) {
        return textResult(`Could not read resource usage: ${reason(err)}`, true);
      }
    },
  );

  const stopProcesses = tool(
    "stop_processes",
    "Stop processes of THIS chat, by the ids resource_usage lists. Each stops alone; what it started keeps running. " +
      "Dispatch itself, the agent and anything with a window are refused.",
    { ids: z.array(z.string().min(1)).min(1).max(100).describe("Process ids, like 1234:1767000000000.") },
    async (args) => {
      if (!ctx.resources) return textResult("stop_processes is not available in this session.", true);
      try {
        const { stopped, failed } = await ctx.resources.stop(args.ids.map((id) => id.trim()));
        const lines = [
          ...(stopped.length ? [`Stopped ${stopped.join(", ")}.`] : []),
          ...(stopped.length ? ["If a background terminal command fails because of this, no message follows; terminal_output shows how it ended."] : []),
          ...failed.map(({ id, error }) => `Not stopped: ${id}. ${error}`),
        ];
        return textResult(lines.join("\n"), stopped.length === 0);
      } catch (err) {
        return textResult(`Could not stop them: ${reason(err)}`, true);
      }
    },
  );

  return { resourceUsage, stopProcesses };
}

/* -------------------------------------------------------------- whose usage */

interface Target {
  scope: Scope;
  /** How the answer names it. */
  title: string;
  /** What history is asked for. Empty for the machine. */
  filter: Pick<UsageQuery, "projectId" | "chatIds">;
  holds: (p: TrackedProcess & { chatId?: string }) => boolean;
  chatName: (chatId: string | undefined) => string;
  projectOf: (chatId: string | undefined) => string | undefined;
  projectName: (projectId: string | undefined) => string;
}

/** A sentence instead, when there is no such chat or project. */
async function resolve(resources: ManagerMcpResources, scope: Scope, id: string | undefined): Promise<Target | string> {
  const [chatList, projectList] = await Promise.all([resources.chats(), resources.projects()]);
  const chats = new Map(chatList.map((c) => [c.id, c]));
  const projects = new Map(projectList.map((p) => [p.id, p.name]));
  const projectOf: Target["projectOf"] = (chatId) => (chatId === undefined ? undefined : chats.get(chatId)?.projectId);
  const names = {
    scope,
    projectOf,
    chatName: (chatId: string | undefined) =>
      chatId ? `"${chats.get(chatId)?.title ?? "a deleted chat"}" (${chatId})` : "no chat (Dispatch itself and what it shares)",
    projectName: (projectId: string | undefined) =>
      projectId ? `"${projects.get(projectId) ?? "a deleted project"}" (${projectId})` : "no project",
  };
  if (scope === "machine") return { ...names, title: "This machine", filter: {}, holds: () => true };
  if (scope === "project") {
    if (!id) return "This chat is in no project. Pass a project id.";
    if (!projects.has(id)) return `No project "${id}" exists. project_list has the ids.`;
    return { ...names, title: `Project ${names.projectName(id)}`, filter: { projectId: id }, holds: (p) => projectOf(p.chatId) === id };
  }
  if (!id || !chats.has(id)) return `No chat "${id ?? ""}" exists. Find the right id with chat_find.`;
  const chatIds = scope === "family" ? ((await resources.family(id)) ?? [id]) : [id];
  const ids = new Set(chatIds);
  const below = scope === "family" ? ` and the ${ids.size - 1} under it` : "";
  return { ...names, title: `Chat ${names.chatName(id)}${below}`, filter: { chatIds }, holds: (p) => p.chatId !== undefined && ids.has(p.chatId) };
}

/* --------------------------------------------------------------------- now */

interface Sum {
  cpuPct: number | null;
  memBytes: number;
  procs: number;
}

async function nowText(resources: ManagerMcpResources, target: Target): Promise<string> {
  const reading = await resources.reading();
  const everything: (TrackedProcess & Partial<Pick<OwnedProcess, "chatId">>)[] = [...reading.owned, ...reading.unowned];
  const mine = everything.filter(target.holds);
  const { busyCores, cores: all, usedBytes, totalBytes } = resources.machine();
  const machine = `Machine: ${busyCores === null ? "CPU not measured yet" : `${busyCores.toFixed(1)} of ${all} cores busy`}, ` +
    `${bytes(usedBytes)} of ${bytes(totalBytes)} in use.`;
  const head = target.scope === "machine" ? "Everything Dispatch started" : target.title;
  const lines = [
    `${head}, now${reading.windowMs ? ` (CPU over the last ${formatDuration(reading.windowMs)})` : ""}: ${mine.length ? sumText(sumOf(mine)) : "no processes"}.${memoryNote(reading.memory)}`,
    machine,
  ];
  if (!mine.length) return lines.join("\n");
  if (target.scope === "machine") lines.push(...ranking("By project", mine, (p) => target.projectName(target.projectOf(p.chatId))));
  if (target.scope !== "chat") lines.push(...ranking("By chat", mine, (p) => target.chatName(p.chatId)));
  lines.push(...ranking("By type", mine, (p) => p.role));
  lines.push("Biggest processes:");
  const sorted = [...mine].sort(heaviest);
  for (const p of sorted.slice(0, MAX_PROCESSES)) {
    const chat = target.scope === "chat" || !p.chatId ? "" : `, chat ${p.chatId}`;
    const age = p.startedAt === undefined ? "" : `, up ${formatDuration(reading.at - p.startedAt)}`;
    lines.push(`- ${p.id} ${what(p.role, p.name, p.label)}: ${cores(p.cpuPct)}, ${bytes(p.memBytes)}${age}${chat}`);
  }
  const rest = sorted.slice(MAX_PROCESSES);
  if (rest.length) {
    const ids = target.scope === "chat" ? rest.slice(0, MAX_IDS).map((p) => `${p.id} ${what(p.role, p.name, p.label)}`) : [];
    lines.push(`- ${rest.length} more: ${sumText(sumOf(rest), false)}${ids.length ? `: ${ids.join(", ")}` : ""}`);
  }
  return lines.join("\n");
}

function ranking<P extends TrackedProcess>(title: string, processes: readonly P[], nameOf: (p: P) => string): string[] {
  const groups = new Map<string, P[]>();
  for (const p of processes) {
    const name = nameOf(p);
    groups.set(name, [...(groups.get(name) ?? []), p]);
  }
  const sums = [...groups].map(([name, held]) => ({ name, ...sumOf(held) })).sort(heaviest);
  return [`${title}:`, ...sums.slice(0, MAX_GROUPS).map((s) => `- ${s.name}: ${sumText(s)}`), ...more(sums.length)];
}

function sumOf(processes: readonly TrackedProcess[]): Sum {
  const measured = processes.filter((p) => p.cpuPct !== null);
  return {
    cpuPct: measured.length ? measured.reduce((n, p) => n + p.cpuPct!, 0) : null,
    memBytes: processes.reduce((n, p) => n + p.memBytes, 0),
    procs: processes.length,
  };
}

/** By CPU, and by memory among those that round to the same. */
function heaviest(a: Pick<Sum, "cpuPct" | "memBytes">, b: Pick<Sum, "cpuPct" | "memBytes">): number {
  return Math.round(b.cpuPct ?? 0) - Math.round(a.cpuPct ?? 0) || b.memBytes - a.memBytes;
}

function sumText(s: Sum, count = true): string {
  return `${cores(s.cpuPct)}, ${bytes(s.memBytes)}${count ? `, ${s.procs} process${s.procs === 1 ? "" : "es"}` : ""}`;
}

/* ---------------------------------------------------------------- over time */

async function pastText(
  resources: ManagerMcpResources, target: Target, window: { from: number; to: number }, signal?: AbortSignal,
): Promise<string> {
  const ask = (groupBy: UsageQuery["groupBy"]): Promise<UsageReport> =>
    resources.history({ ...window, ...target.filter, groupBy }, signal);
  const single = target.scope === "chat";
  const [whole, byRole, third] = await Promise.all([ask(single ? "chat" : "project"), ask("role"), ask(single ? "process" : "chat")]);
  const span = `Last ${formatDuration(window.to - window.from)}`;
  if (whole.recordedSince === null) return `${span}: nothing has been recorded yet.`;
  const since = whole.recordedSince > window.from ? ` (recorded since ${when(whole.recordedSince)})` : "";
  if (!whole.groups.length) return `${span}${since}: no usage recorded.`;

  const lines = [`${span}${since}: ${target.scope === "machine" ? machineText(whole) : whole.groups.map((g) => totalsText(g, true)).join("; ")}.`];
  const section = (title: string, groups: readonly UsageGroup[], name: (g: UsageGroup) => string, omitted = 0): void => {
    lines.push(`${title}, most core time first:`, ...groups.slice(0, MAX_GROUPS).map((g) => `- ${name(g)}: ${totalsText(g)}`), ...more(groups.length + omitted));
  };
  if (target.scope === "machine") section("By project", whole.groups, (g) => target.projectName(g.projectId));
  if (!single) section("By chat", third.groups, (g) => target.chatName(g.chatId));
  section("By type", byRole.groups, (g) => g.key);
  if (single && third.groups.length) {
    section("Processes", third.groups, (g) => `${what(g.role, g.label, g.part)}, ${when(g.startedAt ?? null)} to ${g.endedAt ? when(g.endedAt) : "now"}`, third.omitted);
  }
  return lines.join("\n");
}

/** Times only where asked for: on every line of a ranking they would be most of it. */
function totalsText({ totals: t }: UsageGroup, times = false): string {
  const at = (ms: number | null): string => (times ? ` at ${when(ms)}` : "");
  const parked = t.parkedCoreMs >= 1_000 ? ` (${coreTime(t.parkedCoreMs)} ${times ? "with no turn running" : "with no turn"})` : "";
  return `${coreTime(t.coreMs)}${parked}, ${t.avgCores.toFixed(2)} cores on average over ${formatDuration(t.observedMs)}, ` +
    `peak ${t.peakCores.toFixed(2)} cores${at(t.peakCoresAt)}, peak ${bytes(t.peakMemBytes)}${at(t.peakMemAt)}`;
}

/** The cores' own counters against what Dispatch's processes used. */
function machineText(report: UsageReport): string {
  const ours = report.groups.reduce((n, g) => n + g.totals.coreMs, 0);
  const busy = report.machine.flatMap((p) => p.cores ?? []);
  const average = busy.length ? `; the whole machine averaged ${(busy.reduce((n, c) => n + c, 0) / busy.length).toFixed(2)} busy cores` : "";
  return `${coreTime(ours)} used by Dispatch and its chats${average}`;
}

/* -------------------------------------------------------------------- words */

const more = (total: number): string[] => (total > MAX_GROUPS ? [`- ${total - MAX_GROUPS} more`] : []);

const cores = (pct: number | null): string => (pct === null ? "CPU not measured yet" : `${(pct / 100).toFixed(2)} cores`);

function what(role: string | undefined, name: string | undefined, part: string | undefined): string {
  return `${name ?? "?"} [${[role, part].filter(Boolean).join(" ")}]`;
}

function bytes(n: number): string {
  const mb = n / 1024 ** 2;
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** One core for an hour is a core-hour, whether one process used it or twenty. */
function coreTime(ms: number): string {
  if (ms >= HOUR) return `${(ms / HOUR).toFixed(1)} core-hours`;
  return ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} core-minutes` : `${(ms / 1_000).toFixed(1)} core-seconds`;
}

const memoryNote = (kind: MemoryKind): string =>
  kind === "resident" ? " Memory counts shared pages once per process, so sums read high." : "";
