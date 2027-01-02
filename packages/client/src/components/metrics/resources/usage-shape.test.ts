import { describe, expect, it } from "vitest";
import type { OwnedProcess, TrackedProcess } from "@dispatch/shared";
import type { UsageGroup, UsagePoint, UsageReport } from "@dispatch/shared";
import {
  MACHINE_KEY,
  REST_KEY,
  UNOWNED_KEY,
  drawable,
  assignSlots,
  busiest,
  chartRows,
  chatAverages,
  clusters,
  correctedReading,
  isParked,
  liveByChat,
  loneReadings,
  machineFits,
  niceTicks,
  rank,
  timeTicks,
  trendRuns,
  unownedKind,
} from "./usage-shape.js";

const pt = (t: number, cores: number | null, memBytes: number | null = cores): UsagePoint => ({
  t,
  cores,
  memBytes,
  procs: cores === null ? null : 1,
});

function group(key: string, series: UsagePoint[], totals: Partial<UsageGroup["totals"]> = {}): UsageGroup {
  return {
    key,
    chatId: key,
    series,
    totals: {
      coreMs: 0,
      parkedCoreMs: 0,
      observedMs: 0,
      avgCores: 0,
      peakCores: 0,
      peakCoresAt: null,
      avgMemBytes: 0,
      peakMemBytes: 0,
      peakMemAt: null,
      peakProcs: 0,
      ...totals,
    },
  };
}

function report(groups: UsageGroup[], machine: UsagePoint[], over: Partial<UsageReport> = {}): UsageReport {
  return { from: 0, to: 3, bucketMs: 1, recordedSince: 0, memory: "private", groups, machine, ...over };
}

const proc = (id: string, over: Partial<OwnedProcess> = {}): OwnedProcess => ({
  id,
  pid: 1,
  ppid: 0,
  memBytes: 1,
  cpuPct: 0,
  role: "other",
  chatId: "c",
  match: "tag",
  ...over,
});

describe("chartRows", () => {
  it("leaves a bucket nobody recorded empty, and reads an absent group as zero", () => {
    const r = report(
      [group("a", [pt(0, 1), pt(1, null), pt(2, null)])],
      [pt(0, 4), pt(1, null), pt(2, 3)],
    );
    expect(chartRows(r, "cores", ["a"])).toEqual([
      { t: 0, [MACHINE_KEY]: 4, a: 1, [REST_KEY]: 0 },
      // Recording was off: no keys at all, so the chart breaks here.
      { t: 1 },
      // Recording was on and `a` had nothing running: that is a real zero.
      { t: 2, [MACHINE_KEY]: 3, a: 0, [REST_KEY]: 0 },
    ]);
  });

  it("folds what is not shown, from the whole when the report holds only part", () => {
    const machine = [pt(0, 9)];
    const part = report([group("a", [pt(0, 1)]), group("b", [pt(0, 2)])], machine);
    expect(chartRows(part, "cores", ["a"])[0]![REST_KEY]).toBe(2);
    const whole = report([group("p", [pt(0, 7)])], machine);
    expect(chartRows(part, "cores", ["a", "b"], whole)[0]![REST_KEY]).toBe(4);
  });
});

describe("assignSlots", () => {
  it("keeps a colour through a re-sort and gives a newcomer a free one", () => {
    const first = assignSlots(new Map(), ["a", "b", "c"], 3);
    const next = assignSlots(first, ["c", "d", "a"], 3);
    expect(next.get("a")).toBe(first.get("a"));
    expect(next.get("c")).toBe(first.get("c"));
    expect(next.get("d")).toBe(first.get("b"));
  });

  it("gives no slot past the last", () => {
    expect(assignSlots(new Map(), ["a", "b", "c"], 2).has("c")).toBe(false);
  });
});

describe("parked", () => {
  it("counts a queued chat as parked: its turn has not started", () => {
    expect(isParked("queued")).toBe(true);
    expect(isParked("done")).toBe(true);
    expect(isParked("running")).toBe(false);
    expect(isParked("waiting")).toBe(false);
    // Blocked on a person, but the turn is still open.
    expect(isParked("awaiting-input")).toBe(false);
  });
});

describe("live readings", () => {
  it("keeps CPU unmeasured until something is measured", () => {
    const use = liveByChat([proc("1", { cpuPct: null }), proc("2", { cpuPct: null })]).get("c")!;
    expect(use.cpuPct).toBeNull();
    expect(liveByChat([proc("1", { cpuPct: null }), proc("2", { cpuPct: 30 })]).get("c")!.cpuPct).toBe(30);
  });

  it("corrects shared memory once, and leaves private memory alone", () => {
    const r = { at: 0, memory: "resident" as const, windowMs: 0, owned: [proc("1", { memBytes: 190 })], unowned: [] };
    expect(correctedReading(r).owned[0]!.memBytes).toBeCloseTo(100);
    const exact = { ...r, memory: "private" as const };
    expect(correctedReading(exact)).toBe(exact);
  });

  it("groups by program within the part it belongs to, busiest first", () => {
    const list = clusters([
      proc("1", { name: "node.exe", role: "mcp-server", label: "x", cpuPct: 1 }),
      proc("2", { name: "chrome.exe", role: "browser", cpuPct: 20 }),
      proc("3", { name: "chrome.exe", role: "browser", cpuPct: 30 }),
      proc("4", { name: "node.exe", role: "mcp-server", label: "y", cpuPct: 2 }),
    ]);
    expect(list.map((c) => [c.name, c.label, c.ids.length, c.cpuPct])).toEqual([
      ["chrome.exe", undefined, 2, 50],
      ["node.exe", "y", 1, 2],
      ["node.exe", "x", 1, 1],
    ]);
  });
});

describe("unownedKind", () => {
  it("reads a chatless agent runtime as shared, and only unexplained ones as strays", () => {
    const kind = (role: TrackedProcess["role"]) => unownedKind({ ...proc("1"), role });
    expect(kind("runtime")).toBe("shared");
    expect(kind("dispatch")).toBe("dispatch");
    expect(kind("subapp")).toBe("app");
    expect(kind("browser")).toBe("stray");
  });
});

describe("figures", () => {
  it("averages over the time chats had processes, not over the range", () => {
    const a = chatAverages([
      group("a", [], { coreMs: 300, observedMs: 100, parkedCoreMs: 50 }),
      group("b", [], { coreMs: 100, observedMs: 300 }),
      { ...group("unowned", [], { coreMs: 999, observedMs: 999 }), chatId: undefined },
    ]);
    expect(a).toEqual({ chats: 2, coreMs: 400, parkedCoreMs: 50, coreMsPerChat: 200, coresPerChat: 1 });
  });

  it("has no average without chats", () => {
    expect(chatAverages([])).toMatchObject({ coreMsPerChat: null, coresPerChat: null });
  });

  it("finds the busiest moment of everything together, not of one group", () => {
    const r = report([group("a", [pt(0, 5), pt(1, 4)]), group("b", [pt(0, 0), pt(1, 3)])], []);
    expect(busiest(r, "cores")).toEqual({ value: 7, t: 1 });
  });

  it("breaks ties on the key, so equal rows never swap between refreshes", () => {
    const rows = ["b", "a"].map((k) => ({ group: group(k, [], { coreMs: 1 }), live: null }));
    expect(rank(rows, "core").map((r) => r.group.key)).toEqual(["a", "b"]);
    expect(rank(rows, "core", true).map((r) => r.group.key)).toEqual(["a", "b"]);
  });

  it("gives the group no chat owns a key a chart can use", () => {
    expect(drawable(report([group("", [])], [])).groups[0]!.key).toBe(UNOWNED_KEY);
  });

  it("corrects shared memory for processes but not for the machine", () => {
    const r = drawable(report([group("a", [pt(0, 1, 190)], { avgMemBytes: 190 })], [pt(0, 1, 500)], { memory: "resident" }));
    expect(r.groups[0]!.series[0]!.memBytes).toBeCloseTo(100);
    expect(r.groups[0]!.totals.avgMemBytes).toBeCloseTo(100);
    expect(r.machine[0]!.memBytes).toBe(500);
  });
});

describe("drawing", () => {
  it("drops the machine line only where it would flatten the stack", () => {
    const rows = [{ t: 0, a: 1, [REST_KEY]: 1, [MACHINE_KEY]: 10 }];
    expect(machineFits(rows, ["a"])).toBe(true);
    expect(machineFits([{ ...rows[0]!, [MACHINE_KEY]: 11 }], ["a"])).toBe(false);
  });

  it("marks a reading with nothing on either side, which no line can show", () => {
    const rows = [1, null, 2, 3].map((v, t) => (v === null ? { t } : { t, [MACHINE_KEY]: v }));
    expect([...loneReadings(rows)]).toEqual([0]);
  });

  it("splits a trend at its gaps", () => {
    const runs = trendRuns([pt(0, 1), pt(1, 2), pt(2, null), pt(3, 4), pt(4, 5)], "cores");
    expect(runs).toEqual([
      [{ x: 0, v: 1 }, { x: 0.25, v: 2 }],
      [{ x: 0.75, v: 4 }, { x: 1, v: 5 }],
    ]);
  });

  it("puts times on round local clock times inside the range", () => {
    const from = new Date(2027, 0, 1, 22, 7).getTime();
    const ticks = timeTicks(from, from + 24 * 3_600_000);
    expect(ticks.map((t) => new Date(t).getHours())).toEqual([0, 4, 8, 12, 16, 20]);
    expect(ticks.every((t) => new Date(t).getMinutes() === 0)).toBe(true);
  });

  it("covers the largest value with a few round steps", () => {
    expect(niceTicks(13.2, "cores")).toEqual([0, 5, 10, 15]);
    expect(niceTicks(0, "cores").length).toBeGreaterThan(1);
    const GB = 1024 ** 3;
    expect(niceTicks(30 * GB, "memBytes")).toEqual([0, 8, 16, 24, 32].map((n) => n * GB));
  });
});
