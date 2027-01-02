/**
 * The geometry of the project Home page's pictures, as functions of the data.
 *
 * Hand-drawn SVG and not a chart library: the page is where a project opens, so it has
 * to be there in the frame it is asked for. A month of pull requests is ONE path element
 * here, whatever their number.
 */
import { HOME_WINDOW_MS, METRIC_OTHER_KEY, type HomeWindow, type ProjectActivity, type ProjectPulse, type PulseArea, type PulseCommit } from "@dispatch/shared";
import type { ChatBranch } from "../../stores/chats.js";

/* ---------------------------------------------------------------- the timeline */

export interface Span {
  from: number;
  to: number;
}

const WEEK_MIN = 7 * 24 * 60;
/**
 * How high an arc is, 0 to 1, by how long the pull request was open. Logarithmic, since
 * they take from minutes to weeks: on a linear scale all but the longest lie flat.
 */
export function arcHeight(ms: number): number {
  const minutes = Math.max(0, ms) / 60_000;
  return Math.min(1, Math.max(0.08, Math.log1p(minutes / 5) / Math.log1p(WEEK_MIN / 5)));
}

export interface Arc<T> {
  of: T;
  x0: number;
  x1: number;
  height: number;
}

export function arcs<T extends { openedAt: number; mergedAt?: number }>(
  prs: readonly T[],
  { from, to }: Span,
  width: number,
  height: number,
): Arc<T>[] {
  const x = (ts: number) => ((ts - from) / (to - from)) * width;
  return prs.flatMap((of) => {
    const end = of.mergedAt ?? to;
    if (end < from || of.openedAt > to) return [];
    return [{ of, x0: x(of.openedAt), x1: x(Math.min(end, to)), height: arcHeight(end - of.openedAt) * height }];
  });
}

/** Never narrower than this, so that one of a few minutes is a stem and not a hairline on itself. */
const MIN_RX = 1;
const ellipse = (a: Arc<unknown>) => ({ cx: (a.x0 + a.x1) / 2, rx: Math.max(MIN_RX, (a.x1 - a.x0) / 2) });

/** The upper half of an ellipse standing on `base`. */
export function arcPath(arc: Arc<unknown>, base: number): string {
  const { cx, rx } = ellipse(arc);
  const n = (v: number) => Number(v.toFixed(1));
  return `M${n(cx - rx)} ${base}A${n(rx)} ${n(arc.height)} 0 0 1 ${n(cx + rx)} ${base}`;
}

/** The arc whose line is nearest to a point, within reach of a hand. */
export function nearestArc<T>(all: readonly Arc<T>[], x: number, y: number, base: number, reach = 18): Arc<T> | undefined {
  let best: Arc<T> | undefined;
  let bestAt = reach;
  for (const arc of all) {
    const { cx, rx } = ellipse(arc);
    const off = Math.abs(x - cx);
    const line = off >= rx ? base : base - arc.height * Math.sqrt(1 - (off / rx) ** 2);
    // A stem is as good as vertical: anywhere along it is on it.
    const dy = rx < 6 && y > base - arc.height ? 0 : Math.abs(y - line);
    const at = Math.hypot(Math.max(0, off - rx), dy);
    if (at < bestAt) {
      best = arc;
      bestAt = at;
    }
  }
  return best;
}

export interface Bin extends Span {
  additions: number;
  deletions: number;
  commits: number;
}

const BINS: Record<HomeWindow, number> = { "24h": 24, "7d": 28, "30d": 30 };

/** The lines changed, over the window in equal parts. */
export function bins(commits: readonly PulseCommit[], { from, to }: Span, window: HomeWindow): Bin[] {
  const count = BINS[window];
  const width = (to - from) / count;
  const out: Bin[] = Array.from({ length: count }, (_, i) => ({
    from: from + i * width,
    to: from + (i + 1) * width,
    additions: 0,
    deletions: 0,
    commits: 0,
  }));
  for (const c of commits) {
    const bin = out[Math.min(count - 1, Math.floor((c.ts - from) / width))];
    if (!bin || c.ts < from) continue;
    bin.additions += c.additions;
    bin.deletions += c.deletions;
    bin.commits += 1;
  }
  return out;
}

/** Where the axis is labelled: on the hour, on local midnight, or each week. */
export function ticks({ from, to }: Span, window: HomeWindow): { ts: number; label: string }[] {
  const out: { ts: number; label: string }[] = [];
  const at = new Date(from);
  // Stepped with the calendar, or a clock change in the window moves every label after it.
  if (window === "24h") at.setHours(Math.ceil((at.getHours() + 1) / 6) * 6, 0, 0, 0);
  else at.setHours(24, 0, 0, 0);
  while (at.getTime() < to) {
    const ts = at.getTime();
    const label =
      window === "24h"
        ? at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
        : window === "7d"
          ? at.toLocaleDateString(undefined, { weekday: "short" })
          : at.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    out.push({ ts, label });
    if (window === "24h") at.setHours(at.getHours() + 6);
    else at.setDate(at.getDate() + (window === "7d" ? 1 : 5));
  }
  return out;
}

/* ------------------------------------------------------------------ the footprint */

export interface Tile {
  area: PulseArea;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A squarified treemap: every area its share of the box, as near to square as it goes. */
export function treemap(areas: readonly PulseArea[], width: number, height: number): Tile[] {
  const lines = (a: PulseArea) => a.additions + a.deletions;
  const total = areas.reduce((n, a) => n + lines(a), 0);
  if (total <= 0 || width <= 0 || height <= 0) return [];
  const scale = (width * height) / total;
  const left = [...areas].sort((a, b) => lines(b) - lines(a)).map((area) => ({ area, size: lines(area) * scale }));
  const out: Tile[] = [];
  let [x, y, w, h] = [0, 0, width, height];
  while (left.length) {
    const side = Math.min(w, h);
    const worst = (row: typeof left) => {
      const sum = row.reduce((n, r) => n + r.size, 0);
      return Math.max(...row.map((r) => Math.max((side * side * r.size) / (sum * sum), (sum * sum) / (side * side * r.size))));
    };
    let n = 1;
    while (n < left.length && worst(left.slice(0, n + 1)) <= worst(left.slice(0, n))) n++;
    const row = left.splice(0, n);
    const thick = row.reduce((sum, r) => sum + r.size, 0) / side;
    let along = 0;
    for (const { area, size } of row) {
      const length = size / thick;
      out.push(w < h ? { area, x: x + along, y, w: length, h: thick } : { area, x, y: y + along, w: thick, h: length });
      along += length;
    }
    if (w < h) [y, h] = [y + thick, h - thick];
    else [x, w] = [x + thick, w - thick];
  }
  return out;
}

/**
 * How new each area's work is, 1 for the newest of them to 0 for the oldest. Among
 * themselves and not within the window: work comes in bursts, and a week whose changes
 * all landed on one day would be one flat colour.
 */
export function freshness(areas: readonly PulseArea[]): (area: PulseArea) => number {
  const at = areas.map((a) => a.meanTs);
  const [oldest, newest] = [Math.min(...at), Math.max(...at)];
  return (area) => (newest > oldest ? (area.meanTs - oldest) / (newest - oldest) : 1);
}

/* ----------------------------------------------------------------------- the lanes */

export interface Lane {
  branch: ChatBranch;
  /** How busy each part of the window was, 0 to 1 of the busiest part of any lane. */
  cells: number[];
  total: number;
}

const CELLS: Record<HomeWindow, number> = { "24h": 24, "7d": 56, "30d": 60 };

/**
 * One lane per piece of work: a chat, with the reviewers and chats it started added to it.
 *
 * @returns also how many chats had activity and no lane, drawn or not loaded.
 */
export function lanes(
  { from, to, series }: ProjectActivity,
  branches: readonly ChatBranch[],
  window: HomeWindow,
  max = 7,
): { lanes: Lane[]; others: number } {
  const count = CELLS[window];
  const width = (to - from) / count;
  const rootOf = new Map<string, ChatBranch>();
  for (const b of branches) for (const c of [b.chat, ...b.descendants]) rootOf.set(c.id, b);

  const byRoot = new Map<ChatBranch, Lane & { chats: number }>();
  let unknown = series.truncated;
  for (const s of series.series) {
    if (s.key === METRIC_OTHER_KEY || !s.key) continue;
    const branch = rootOf.get(s.key);
    if (!branch) {
      unknown += 1;
      continue;
    }
    let lane = byRoot.get(branch);
    if (!lane) byRoot.set(branch, (lane = { branch, cells: new Array<number>(count).fill(0), total: 0, chats: 0 }));
    lane.chats += 1;
    lane.total += s.total;
    s.values.forEach((n, i) => {
      // The first hour starts before the window does.
      const cell = Math.min(count - 1, Math.max(0, Math.floor((series.buckets[i]! - from) / width)));
      lane.cells[cell]! += n;
    });
  }
  const ranked = [...byRoot.values()].sort((a, b) => b.total - a.total);
  const shown = ranked.slice(0, max);
  const peak = Math.max(1, ...shown.flatMap((l) => l.cells));
  return {
    lanes: shown.map(({ branch, cells, total }) => ({ branch, total, cells: cells.map((n) => n / peak) })),
    others: unknown + ranked.slice(max).reduce((n, l) => n + l.chats, 0),
  };
}

/* ---------------------------------------------------------------------- the headline */

export interface Digest {
  /** What it covers: since you left, or the window where that is not known or says nothing. */
  since: number | null;
  merged: number;
  commits: number;
  lines: number;
}

/**
 * Whether a pull request has merged whose commit is not in the history yet.
 *
 * The registry hears of a merge from GitHub, and only then is the trunk fetched, so the
 * read that the merge sets off can be seconds too early. Only for a fresh one: where
 * nothing fetches, its commit never comes.
 */
export function isBehind({ commits, prs, computedAt }: Pick<ProjectPulse, "commits" | "prs" | "computedAt">): boolean {
  // GitHub commits a moment before it says that it merged.
  const has = (commits[0]?.ts ?? 0) + 5_000;
  return prs.some((p) => p.mergedAt !== undefined && p.mergedAt > has && computedAt - p.mergedAt < 2 * 60_000);
}

/** What to lead with. An absence longer than the history we have is not one we can sum up. */
export function digest(
  since: number | undefined,
  now: number,
  window: HomeWindow,
  commits: readonly PulseCommit[],
  prs: readonly { mergedAt?: number }[],
): Digest {
  const known = since !== undefined && now - since < HOME_WINDOW_MS["30d"];
  const from = known ? since : now - HOME_WINDOW_MS[window];
  const landed = commits.filter((c) => c.ts >= from);
  return {
    since: known ? since : null,
    merged: prs.filter((p) => p.mergedAt !== undefined && p.mergedAt >= from).length,
    commits: landed.length,
    lines: landed.reduce((n, c) => n + c.additions + c.deletions, 0),
  };
}
