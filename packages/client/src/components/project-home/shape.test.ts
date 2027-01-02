import { describe, expect, it } from "vitest";
import type { Chat, PulseArea, PulseCommit, PulsePr } from "@dispatch/shared";
import type { ChatBranch } from "../../stores/chats.js";
import { arcHeight, arcPath, arcs, bins, digest, freshness, isBehind, lanes, nearestArc, ticks, treemap } from "./shape.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 20, 12);
const WEEK = { from: NOW - 7 * DAY, to: NOW };

const commit = (ts: number, additions = 1, deletions = 0): PulseCommit => ({ sha: `${ts}`, ts, subject: "s", author: "a", additions, deletions, files: 1 });
const area = (path: string, additions: number): PulseArea => ({ path, rest: false, additions, deletions: 0, commits: 1, lastTs: NOW, meanTs: NOW });

describe("arcs", () => {
  it("are higher the longer a pull request was open, and never flat or over the top", () => {
    const heights = [0, 5 * 60_000, HOUR, DAY, 7 * DAY, 90 * DAY].map(arcHeight);
    expect(heights).toEqual([...heights].sort((a, b) => a - b));
    expect(heights[0]).toBeGreaterThan(0);
    expect(heights.at(-1)).toBe(1);
  });

  it("run from opened to merged, to now while open, and leave out what was over before", () => {
    const open = { openedAt: NOW - DAY };
    const merged = { openedAt: NOW - 9 * DAY, mergedAt: NOW - 3.5 * DAY };
    const old = { openedAt: NOW - 9 * DAY, mergedAt: NOW - 8 * DAY };
    const drawn = arcs<{ openedAt: number; mergedAt?: number }>([open, merged, old], WEEK, 700, 100);
    expect(drawn.map((a) => a.of)).toEqual([open, merged]);
    expect(drawn[0]).toMatchObject({ x0: 600, x1: 700 });
    expect(drawn[1]).toMatchObject({ x0: -200, x1: 350 });
  });

  it("are found by the line nearest to the pointer, and not from far away", () => {
    const wide = { of: "wide", x0: 0, x1: 200, height: 100 };
    const stem = { of: "stem", x0: 99, x1: 100, height: 40 };
    const at = (x: number, y: number) => nearestArc([wide, stem], x, y, 120)?.of;
    expect(at(100, 22)).toBe("wide");
    expect(at(101, 95)).toBe("stem");
    expect(at(2, 118)).toBe("wide");
    expect(at(300, 118)).toBeUndefined();
  });

  it("have a width even when opened and merged in the same minute", () => {
    expect(arcPath({ of: 0, x0: 50, x1: 50, height: 10 }, 100)).toBe("M49 100A1 10 0 0 1 51 100");
  });
});

describe("bins", () => {
  it("put every commit of the window in one, the last moment included", () => {
    const all = bins([commit(WEEK.from, 3), commit(NOW, 5, 2), commit(WEEK.from - 1, 100)], WEEK, "7d");
    expect(all).toHaveLength(28);
    expect(all[0]).toMatchObject({ additions: 3, commits: 1 });
    expect(all.at(-1)).toMatchObject({ additions: 5, deletions: 2, commits: 1, to: NOW });
    expect(all.reduce((n, b) => n + b.commits, 0)).toBe(2);
  });
});

describe("ticks", () => {
  it.each(["24h", "7d", "30d"] as const)("are inside a %s window, in order and few enough to read", (window) => {
    const span = { from: NOW - { "24h": 1, "7d": 7, "30d": 30 }[window] * DAY, to: NOW };
    const at = ticks(span, window).map((t) => t.ts);
    expect(at.length).toBeGreaterThanOrEqual(3);
    expect(at.length).toBeLessThanOrEqual(7);
    expect(at.every((ts) => ts > span.from && ts < span.to)).toBe(true);
    expect(at).toEqual([...new Set(at)].sort((a, b) => a - b));
  });
});

describe("treemap", () => {
  it("fills the box exactly, each area in proportion and none outside", () => {
    const tiles = treemap([area("a", 60), area("b", 25), area("c", 10), area("d", 5)], 300, 200);
    const size = (path: string) => tiles.filter((t) => t.area.path === path).reduce((n, t) => n + t.w * t.h, 0);
    expect(size("a")).toBeCloseTo(36_000);
    expect(size("d")).toBeCloseTo(3_000);
    for (const t of tiles) {
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.x + t.w).toBeLessThanOrEqual(300.001);
      expect(t.y + t.h).toBeLessThanOrEqual(200.001);
    }
  });

  it("is empty before the box has a size, and where nothing changed", () => {
    expect(treemap([area("a", 1)], 0, 200)).toEqual([]);
    expect(treemap([], 300, 200)).toEqual([]);
  });

  it("is tinted from the oldest work in it to the newest", () => {
    const at = (meanTs: number) => ({ ...area("a", 1), meanTs });
    const areas = [at(NOW), at(NOW - HOUR), at(NOW - 2 * HOUR)];
    expect(areas.map(freshness(areas))).toEqual([1, 0.5, 0]);
    expect([at(NOW)].map(freshness([at(NOW)]))).toEqual([1]);
  });
});

describe("lanes", () => {
  const branch = (id: string, ...under: string[]) =>
    ({ chat: { id } as Chat, descendants: under.map((d) => ({ id: d }) as Chat), children: [], section: "idle" }) as unknown as ChatBranch;
  const activity = (rows: Record<string, number[]>, truncated = 0) => ({
    from: NOW - DAY,
    to: NOW,
    series: {
      bucket: "hour" as const,
      buckets: [NOW - DAY - HOUR / 2, NOW - DAY + HOUR, NOW - HOUR],
      total: 0,
      truncated,
      series: Object.entries(rows).map(([key, values]) => ({ key, label: key, values, total: values.reduce((a, b) => a + b, 0) })),
    },
  });

  it("add a chat's reviewers to it, and are the busiest first", () => {
    const { lanes: drawn, others } = lanes(activity({ a: [1, 0, 0], b: [0, 3, 0], "b-review": [0, 2, 5] }), [branch("a"), branch("b", "b-review")], "24h");
    expect(drawn.map((l) => [l.branch.chat.id, l.total])).toEqual([["b", 10], ["a", 1]]);
    expect(drawn[0]!.cells[1]).toBe(1);
    expect(drawn[0]!.cells[23]).toBe(1);
    expect(drawn[1]!.cells[0]).toBe(0.2);
    expect(others).toBe(0);
  });

  it("count what they leave out: chats not loaded, folded by the server, or past the last lane", () => {
    const rows = { a: [3, 0, 0], b: [2, 0, 0], gone: [9, 0, 0], __other__: [50, 0, 0], "": [1, 0, 0] };
    const out = lanes(activity(rows, 4), [branch("a"), branch("b")], "24h", 1);
    expect(out.lanes.map((l) => l.branch.chat.id)).toEqual(["a"]);
    expect(out.others).toBe(6);
  });
});

describe("isBehind", () => {
  const pulse = (mergedAt: number | undefined, newest: number) => ({ commits: [commit(newest)], prs: [{ mergedAt } as PulsePr], computedAt: NOW });

  it("is for a merge of a moment ago whose commit is missing", () => {
    expect(isBehind(pulse(NOW - 20_000, NOW - HOUR))).toBe(true);
    expect(isBehind({ ...pulse(NOW - 20_000, 0), commits: [] })).toBe(true);
  });

  it("is not for one that is there, an old one, or an open one", () => {
    expect(isBehind(pulse(NOW - 20_000, NOW - 21_000))).toBe(false);
    expect(isBehind(pulse(NOW - HOUR, NOW - DAY))).toBe(false);
    expect(isBehind(pulse(undefined, NOW - DAY))).toBe(false);
  });
});

describe("digest", () => {
  const commits = [commit(NOW - HOUR, 10, 5), commit(NOW - 2 * DAY, 100)];
  const prs = [{ mergedAt: NOW - HOUR }, {}];

  it("is about the time since you left, also when nothing happened", () => {
    expect(digest(NOW - 2 * HOUR, NOW, "7d", commits, prs)).toEqual({ since: NOW - 2 * HOUR, merged: 1, commits: 1, lines: 15 });
    expect(digest(NOW - 60_000, NOW, "7d", commits, prs)).toMatchObject({ since: NOW - 60_000, commits: 0 });
  });

  it("is about the window on a first visit, and after longer than the history goes back", () => {
    const week = { since: null, merged: 1, commits: 2, lines: 115 };
    expect(digest(undefined, NOW, "7d", commits, prs)).toEqual(week);
    expect(digest(NOW - 45 * DAY, NOW, "7d", commits, prs)).toEqual(week);
  });
});
