/**
 * The arithmetic behind the Resources page, kept out of the components so it can
 * be tested without rendering one.
 */
import {
  privateEstimate,
  type ChatStatus,
  type OwnedProcess,
  type ProcessOwnershipReading,
  type ProcessRole,
  type TrackedProcess,
} from "@dispatch/shared";
import type { UsageGroup, UsagePoint, UsageReport } from "@dispatch/shared";

export type UsageMeasure = "cores" | "memBytes";

/* ------------------------------------------------------------------ words */

export const ROLE_LABEL: Record<ProcessRole, string> = {
  runtime: "Agent",
  "mcp-server": "MCP servers",
  terminal: "Terminals",
  subapp: "Apps",
  browser: "Browsers",
  dispatch: "Dispatch",
  other: "Other commands",
};

/** The order a chat's processes are listed in, and the fixed colour of each kind. */
export const ROLE_ORDER: readonly ProcessRole[] = [
  "runtime",
  "mcp-server",
  "browser",
  "terminal",
  "subapp",
  "dispatch",
  "other",
];

/** Why Dispatch thinks a process belongs to its chat, as a sentence. */
export function matchReason(p: Pick<OwnedProcess, "match" | "heldBy">): string {
  switch (p.match) {
    case "handle":
      return "Dispatch started it for this chat and still holds it.";
    case "tag":
      return "It carries this chat's tag, which everything the chat starts inherits.";
    case "ancestor":
      return "It was started by another process that belongs to this chat.";
    case "remembered":
      return p.heldBy
        ? "It was matched to this chat earlier, through a process that has since exited."
        : "It was matched to this chat earlier. What started it has exited, so it is a leftover.";
    case "browser-marker":
      return "Its command line names this chat's browser folder.";
  }
}

/** Cores to the precision a reader can use. */
export function formatCores(n: number): string {
  if (!Number.isFinite(n) || n < 0.005) return "0";
  return n < 10 ? n.toFixed(2) : n.toFixed(1);
}

/* ----------------------------------------------------------------- parked */

/**
 * No turn is running, by the server's own definition (`TURN_STATUS`): a turn
 * waiting on a person is still a turn, and stopping it would lose the question.
 *
 * `queued` is parked here although the sidebar counts it as
 * working: a queued chat's turn has not started, so any CPU it burns is left
 * over from an earlier one. On 2027-01-01 two queued chats were using 6.7 cores.
 */
export function isParked(status: ChatStatus | undefined): boolean {
  return status !== "running" && status !== "waiting" && status !== "awaiting-input";
}

/** Below this a parked chat is idling, not burning: a quarter of a core. */
export const PARKED_NOTABLE_PCT = 25;

export interface ProcessCluster {
  name: string;
  role: ProcessRole;
  label?: string;
  ids: string[];
  cpuPct: number;
  memBytes: number;
}

/** Processes that are one thing to a reader: the same program inside the same part. */
export function clusters(procs: readonly TrackedProcess[]): ProcessCluster[] {
  const by = new Map<string, ProcessCluster>();
  for (const p of procs) {
    const name = p.name ?? "unknown";
    const key = JSON.stringify([p.role, p.label, name]);
    let c = by.get(key);
    if (!c) by.set(key, (c = { name, role: p.role, label: p.label, ids: [], cpuPct: 0, memBytes: 0 }));
    c.ids.push(p.id);
    c.cpuPct += p.cpuPct ?? 0;
    c.memBytes += p.memBytes;
  }
  return [...by.values()].sort((a, b) => b.cpuPct - a.cpuPct || b.memBytes - a.memBytes);
}

export interface LiveUse {
  cpuPct: number | null;
  memBytes: number;
  procs: TrackedProcess[];
}

/** What each chat is using in one reading. CPU is null until something is measured. */
export function liveByChat(owned: readonly OwnedProcess[]): Map<string, LiveUse> {
  const out = new Map<string, LiveUse>();
  for (const p of owned) {
    let use = out.get(p.chatId);
    if (!use) out.set(p.chatId, (use = { cpuPct: null, memBytes: 0, procs: [] }));
    if (p.cpuPct !== null) use.cpuPct = (use.cpuPct ?? 0) + p.cpuPct;
    use.memBytes += p.memBytes;
    use.procs.push(p);
  }
  return out;
}

/* ------------------------------------------------------------- unassigned */

export type UnownedKind = "dispatch" | "shared" | "app" | "stray";

/**
 * What a process no chat owns is there for. An agent runtime with no chat is one
 * several chats share (Codex's), which is by design. Only `stray` is a surprise.
 */
export function unownedKind(p: TrackedProcess): UnownedKind {
  if (p.role === "dispatch") return "dispatch";
  if (p.role === "runtime") return "shared";
  if (p.role === "subapp") return "app";
  return "stray";
}

/* ---------------------------------------------------------------- colours */

/**
 * Give each key a colour slot, keeping the one it already had. A refresh, a new
 * range or a re-sort must not repaint what the reader has learned. A key past
 * the last slot gets none and is folded.
 */
export function assignSlots(
  prev: ReadonlyMap<string, number>,
  keys: readonly string[],
  slots: number,
): Map<string, number> {
  const shown = keys.slice(0, slots);
  const next = new Map<string, number>();
  for (const k of shown) {
    const had = prev.get(k);
    if (had !== undefined && had < slots) next.set(k, had);
  }
  const taken = new Set(next.values());
  let free = 0;
  for (const k of shown) {
    if (next.has(k)) continue;
    while (taken.has(free)) free += 1;
    taken.add(free);
    next.set(k, free);
  }
  return next;
}

/* ------------------------------------------------------------------ chart */

export const REST_KEY = "__rest__";
export const MACHINE_KEY = "__machine__";

/** One X of the chart. A missing key is a gap, and is never drawn as zero. */
export type ChartRow = { t: number } & Record<string, number | undefined>;

/**
 * Line the groups up by time, folding everything not in `shown` into the rest.
 *
 * `whole` is what the groups are a part of, when they are not all of it: the
 * chat chart asks for only the busiest chats, and the rest is the difference.
 *
 * A bucket nobody recorded has no machine reading either, and that is what makes
 * it a gap. Inside a recorded bucket a group with no reading simply was not
 * running, which really is zero; leaving it out would break the whole stack.
 */
export function chartRows(
  report: UsageReport,
  measure: UsageMeasure,
  shown: readonly string[],
  whole: UsageReport | null = null,
): ChartRow[] {
  const at = (series: readonly UsagePoint[]) => new Map(series.map((p) => [p.t, p[measure]]));
  const groups = report.groups.map((g) => ({ key: g.key, at: at(g.series) }));
  const wholes = whole?.groups.map((g) => at(g.series)) ?? null;
  const visible = new Set(shown);
  return report.machine.map((m) => {
    const row: ChartRow = { t: m.t };
    const machine = m[measure];
    if (machine === null) return row;
    row[MACHINE_KEY] = machine;
    let sum = 0;
    let listed = 0;
    for (const g of groups) {
      const v = g.at.get(m.t) ?? 0;
      sum += v;
      if (visible.has(g.key)) {
        row[g.key] = v;
        listed += v;
      }
    }
    const total = wholes ? wholes.reduce((n, w) => n + (w.get(m.t) ?? 0), 0) : sum;
    row[REST_KEY] = Math.max(0, total - listed);
    return row;
  });
}

/**
 * Whether the machine's line leaves the stack readable. On a machine busy with
 * something else it sets the scale, and what the reader came for is a flat line.
 */
export function machineFits(rows: readonly ChartRow[], keys: readonly string[]): boolean {
  let stack = 0;
  let machine = 0;
  for (const r of rows) {
    stack = Math.max(stack, keys.reduce((n, k) => n + (r[k] ?? 0), r[REST_KEY] ?? 0));
    machine = Math.max(machine, r[MACHINE_KEY] ?? 0);
  }
  return stack * 5 >= machine;
}

/**
 * Where a reading has no neighbour on either side. There is no line to draw
 * there, so without a dot the first minute ever recorded is an empty chart.
 */
export function loneReadings(rows: readonly ChartRow[]): ReadonlySet<number> {
  const has = (i: number) => rows[i]?.[MACHINE_KEY] !== undefined;
  return new Set(rows.flatMap((r, i) => (has(i) && !has(i - 1) && !has(i + 1) ? [r.t] : [])));
}

/** Axis ticks from zero to just past `max`, at steps a reader would pick. */
export function niceTicks(max: number, measure: UsageMeasure, target = measure === "cores" ? 4 : 5): number[] {
  const GB = 1024 ** 3;
  // Memory steps in powers of two of a GB: a round byte count is not a round GB.
  const unit = measure === "memBytes" ? (max < GB ? 1024 ** 2 : GB) : 1;
  const top = Math.max(max / unit, measure === "cores" ? 0.1 : 1);
  const raw = top / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step =
    measure === "memBytes"
      ? 2 ** Math.ceil(Math.log2(raw))
      : ([1, 2, 5, 10].find((s) => s * mag >= raw) ?? 10) * mag;
  const ticks: number[] = [];
  for (let i = 0; i <= Math.ceil(top / step - 1e-9); i += 1) ticks.push(Number((i * step).toPrecision(6)) * unit);
  return ticks;
}

/** A clock for a short range, a date for a long one. Local time, like the reader's. */
export function timeTick(spanMs: number): (t: number) => string {
  const fmt = new Intl.DateTimeFormat(
    undefined,
    spanMs <= 36 * 3_600_000
      ? { hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric" },
  );
  return (t) => fmt.format(new Date(t));
}

const TIME_STEPS = [5, 10, 15, 30, 60, 120, 180, 240, 360, 720, 1440, 2880, 7200].map((m) => m * 60_000);

/** Axis times on round local clock times, about `target` of them. */
export function timeTicks(from: number, to: number, target = 6): number[] {
  const step = TIME_STEPS.find((s) => (to - from) / s <= target) ?? TIME_STEPS[TIME_STEPS.length - 1]!;
  // Counted from local midnight, so "every 4 hours" lands on 4:00 and 8:00 here
  // rather than in UTC.
  const midnight = new Date(from).setHours(0, 0, 0, 0);
  const ticks: number[] = [];
  for (let t = midnight + Math.ceil((from - midnight) / step) * step; t <= to; t += step) ticks.push(t);
  return ticks;
}

/* --------------------------------------------------------------- rankings */

export type RankKey = "now" | "avg" | "peak" | "core" | "mem" | "parked";

export interface RankRow {
  group: UsageGroup;
  /** Null when it holds nothing right now. */
  live: { cpuPct: number | null; memBytes: number } | null;
}

export function rankValue(r: RankRow, by: RankKey): number {
  const t = r.group.totals;
  switch (by) {
    case "now":
      return r.live?.cpuPct ?? -1;
    case "avg":
      return t.avgCores;
    case "peak":
      return t.peakCores;
    case "core":
      return t.coreMs;
    case "mem":
      return t.avgMemBytes;
    case "parked":
      return t.parkedCoreMs;
  }
}

/** Biggest first, or smallest. Ties break on the key, so a refresh cannot shuffle equals. */
export function rank(rows: readonly RankRow[], by: RankKey, ascending = false): RankRow[] {
  const dir = ascending ? -1 : 1;
  return [...rows].sort(
    (a, b) => dir * (rankValue(b, by) - rankValue(a, by)) || a.group.key.localeCompare(b.group.key),
  );
}

export interface ChatAverages {
  chats: number;
  coreMs: number;
  parkedCoreMs: number;
  /** Core time divided by the number of chats. */
  coreMsPerChat: number | null;
  /** Cores a chat used on average while it had processes. */
  coresPerChat: number | null;
}

export function chatAverages(groups: readonly UsageGroup[]): ChatAverages {
  const chats = groups.filter((g) => g.chatId);
  const sum = (f: (g: UsageGroup) => number) => chats.reduce((n, g) => n + f(g), 0);
  const coreMs = sum((g) => g.totals.coreMs);
  const observed = sum((g) => g.totals.observedMs);
  return {
    chats: chats.length,
    coreMs,
    parkedCoreMs: sum((g) => g.totals.parkedCoreMs),
    coreMsPerChat: chats.length ? coreMs / chats.length : null,
    coresPerChat: observed > 0 ? coreMs / observed : null,
  };
}

/** The busiest recorded moment of everything in a report, added up. */
export function busiest(report: UsageReport, measure: UsageMeasure): { value: number; t: number } | null {
  const sums = new Map<number, number>();
  for (const g of report.groups) {
    for (const p of g.series) {
      const v = p[measure];
      if (v !== null) sums.set(p.t, (sums.get(p.t) ?? 0) + v);
    }
  }
  let best: { value: number; t: number } | null = null;
  for (const [t, value] of sums) if (!best || value > best.value) best = { value, t };
  return best;
}

/** A trend's readings split at its gaps, each at its place along the width (0..1). */
export function trendRuns(
  series: readonly UsagePoint[],
  measure: UsageMeasure,
): { x: number; v: number }[][] {
  const runs: { x: number; v: number }[][] = [];
  let run: { x: number; v: number }[] | null = null;
  const last = Math.max(1, series.length - 1);
  series.forEach((p, i) => {
    const v = p[measure];
    if (v === null) {
      run = null;
      return;
    }
    if (!run) runs.push((run = []));
    run.push({ x: i / last, v });
  });
  return runs;
}

/**
 * The live processes with their memory as private memory, the same as
 * {@link drawable} does for history. Done once, here, so a figure on the page is
 * never corrected twice or not at all.
 */
export function correctedReading(r: ProcessOwnershipReading): ProcessOwnershipReading {
  if (r.memory === "private") return r;
  const fix = <T extends TrackedProcess>(p: T): T => ({ ...p, memBytes: privateEstimate(p.memBytes, r.memory) });
  return { ...r, owned: r.owned.map(fix), unowned: r.unowned.map(fix) };
}

/** The group for what no chat owns. Its key on the wire is empty, which a chart cannot plot by. */
export const UNOWNED_KEY = "__unowned__";

/**
 * A report ready to draw: every group has a key, and every process's memory is
 * private memory, so nothing past the store has to ask which kind it holds. The
 * machine's own figure is a real total and is left alone. See `SHARED_PAGE_FACTOR`.
 */
export function drawable(raw: UsageReport): UsageReport {
  const report = { ...raw, groups: raw.groups.map((g) => (g.key ? g : { ...g, key: UNOWNED_KEY })) };
  if (report.memory === "private") return report;
  const fix = (n: number) => privateEstimate(n, report.memory);
  return {
    ...report,
    groups: report.groups.map((g) => ({
      ...g,
      totals: {
        ...g.totals,
        avgMemBytes: fix(g.totals.avgMemBytes),
        peakMemBytes: fix(g.totals.peakMemBytes),
      },
      series: g.series.map((p) => ({ ...p, memBytes: p.memBytes === null ? null : fix(p.memBytes) })),
    })),
  };
}
