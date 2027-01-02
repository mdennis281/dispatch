import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageGroup, UsageQuery, UsageReport } from "@dispatch/shared";
import { StateDb } from "../../store/db.js";
import { removeTemp } from "../../temp.testkit.js";
import { ProcessTracker } from "../process-tracker.js";
import type { ProcRow } from "../processes.js";
import { FINE_RETENTION_MS, ResourceLedger } from "./ledger.js";
import { DAY, HOUR, MINUTE } from "./minutes.js";
import { usageReport } from "./report.js";
import { ResourceHistory } from "./service.js";

const MB = 1024 * 1024;
const CORES = 8;
/** The start of an hour. */
const T0 = Date.UTC(2027, 0, 1, 12);

let dir: string;
let db: StateDb;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cm-history-"));
  db = new StateDb(dir);
});
afterEach(async () => {
  db.close();
  await removeTemp(dir);
});

interface Proc {
  ppid?: number;
  chatId?: string;
  name?: string;
  origin?: string;
  /** Cores it burns from now on. */
  load?: number;
  mem?: number;
}

/** A machine whose processes burn exactly what they are told to, and the recorder watching it. */
function machine(start = T0) {
  let now = start;
  const table = new Map<number, ProcRow & { load: number }>();
  const turns = new Set<string>();
  const projects = new Map([["a", "p1"], ["b", "p1"], ["c", "p2"]]);
  let busy = 0;
  let total = 0;
  let failing = false;
  let during: (() => void) | undefined;
  const add = (pid: number, p: Proc = {}): void => void table.set(pid, {
    pid, ppid: p.ppid ?? 1, name: p.name ?? "node.exe", startedAt: now, cpuMs: 0, load: p.load ?? 0,
    privateBytes: p.mem ?? 100 * MB,
    ...(p.chatId && { owner: { chatId: p.chatId, instanceId: "me", origin: p.origin } }),
  });
  add(1, { ppid: 0 });
  const track = () => new ProcessTracker({
    read: async () => (during?.(), failing ? [] : [...table.values()].map((r) => ({ ...r }))),
    sessionPids: () => new Map(),
    instanceId: () => "me",
    serverPid: 1,
    intervalMs: 0,
    now: () => now,
    cpus: () => [{ model: "t", speed: 1, times: { user: busy, nice: 0, sys: 0, idle: total - busy, irq: 0 } }],
  });
  let tracker = track();
  const open = () => new ResourceHistory({
    ledger: new ResourceLedger(db),
    reader: { call: (async (_m: string, arg: Parameters<typeof usageReport>[1]) => usageReport(db, arg)) as never },
    store: {
      listChats: async () => [{ id: "a", title: "Chat A" }] as never,
      listProjects: async () => [{ id: "p1", name: "One" }] as never,
    },
    projectOf: (id) => projects.get(id),
    turnRunning: (id) => turns.has(id),
    serverPid: 1,
    cores: () => CORES,
    usedMemory: () => 1_000 * MB,
    now: () => now,
  });
  let history = open();
  const sweep = async (): Promise<void> => history.record(await tracker.sweep());
  const pass = (ms: number): void => {
    now += ms;
    for (const r of table.values()) {
      r.cpuMs! += r.load * ms;
      busy += r.load * ms;
    }
    total += CORES * ms;
  };
  return {
    add, turns, projects, sweep, pass,
    sawTurn: (id: string) => history.sawTurn(id),
    now: () => now,
    set: (pid: number, over: Partial<ProcRow & { load: number }>) => Object.assign(table.get(pid)!, over),
    exit: (pid: number) => table.delete(pid),
    fail: (v: boolean) => (failing = v),
    /** What happens while the table is being read, before it is taken. */
    whileReading: (f?: () => void) => (during = f),
    /** Let time go by, swept every ten seconds. */
    run: async (ms: number) => {
      for (const end = now + ms; now < end; ) {
        pass(Math.min(10_000, end - now));
        await sweep();
      }
    },
    /** Dispatch stops and starts again. */
    restart: () => {
      history.stop();
      history = open();
      tracker = track();
    },
    report: (q: Partial<UsageQuery> & Pick<UsageQuery, "groupBy">): Promise<UsageReport> =>
      history.report({ from: start, to: now, ...q }),
  };
}

const find = (r: UsageReport, key: string): UsageGroup => {
  const g = r.groups.find((x) => x.key === key);
  if (!g) throw new Error(`no group ${JSON.stringify(key)} in ${r.groups.map((x) => x.key).join()}`);
  return g;
};

describe("a known load", () => {
  it("comes back the same for the process, the chat, its project and its role", async () => {
    const m = machine();
    m.add(10, { chatId: "a", load: 1, mem: 300 * MB });
    m.add(11, { chatId: "a", origin: "mcp:playwright", load: 0.5, mem: 50 * MB });
    m.add(20, { chatId: "b", load: 0.25 });
    m.add(30, { chatId: "c", load: 2 });
    await m.sweep();
    await m.run(5 * MINUTE);

    const chats = await m.report({ groupBy: "chat" });
    expect(find(chats, "a")).toMatchObject({ label: "Chat A", chatId: "a", projectId: "p1" });
    expect(find(chats, "a").totals).toMatchObject({
      coreMs: 450_000, observedMs: 5 * MINUTE, avgCores: 1.5, peakCores: 1.5,
      avgMemBytes: 350 * MB, peakMemBytes: 350 * MB, peakProcs: 2,
    });
    // Most core time first, and what no chat owns is there too: the server.
    expect(chats.groups.map((g) => g.key)).toEqual(["c", "a", "b", ""]);

    const projects = await m.report({ groupBy: "project" });
    expect(find(projects, "p1")).toMatchObject({ label: "One", totals: { coreMs: 525_000, avgCores: 1.75, peakProcs: 3 } });
    const roles = await m.report({ groupBy: "role", chatIds: ["a"] });
    expect(find(roles, "mcp-server").totals.coreMs).toBe(150_000);
    expect(roles.groups).toHaveLength(2);

    const procs = await m.report({ groupBy: "process", chatIds: ["a"] });
    expect(procs.groups.map((g) => g.totals.coreMs)).toEqual([300_000, 150_000]);
    expect(procs.groups[0]).toMatchObject({ processId: `10:${T0}`, startedAt: T0, label: "node.exe", role: "other" });
    expect(procs.groups[0]!.endedAt).toBeUndefined();

    expect(chats.machine).toHaveLength(5);
    expect(chats.bucketMs).toBe(MINUTE);
    expect(chats.machine[2]).toEqual({ t: T0 + 2 * MINUTE, cores: 3.75, memBytes: 1_000 * MB, procs: 5 });
    expect(find(chats, "a").series[2]).toEqual({ t: T0 + 2 * MINUTE, cores: 1.5, memBytes: 350 * MB, procs: 2 });
  });

  it("says when the peak was", async () => {
    const m = machine();
    m.add(10, { chatId: "a", load: 0.1, mem: 100 * MB });
    await m.sweep();
    await m.run(3 * MINUTE);
    m.set(10, { load: 4, privateBytes: 900 * MB });
    await m.run(MINUTE);
    m.set(10, { load: 0.1, privateBytes: 100 * MB });
    await m.run(3 * MINUTE);
    const { totals } = find(await m.report({ groupBy: "chat" }), "a");
    expect(totals).toMatchObject({ peakCoresAt: T0 + 3 * MINUTE, peakMemBytes: 900 * MB, peakMemAt: T0 + 3 * MINUTE });
    expect(totals.peakCores).toBeCloseTo(4);
  });

  it("charges a process born between two sweeps for its time, not for the whole interval", async () => {
    const m = machine();
    await m.sweep();
    m.pass(6_000);
    m.add(10, { chatId: "a", load: 1 });
    m.pass(4_000);
    await m.sweep();
    expect(find(await m.report({ groupBy: "chat" }), "a").totals).toMatchObject({ coreMs: 4_000, observedMs: 4_000, avgCores: 1 });
  });
});

it("does not make a burst of cores out of a process that started while the table was being read", async () => {
  const m = machine();
  await m.sweep();
  m.pass(10_000);
  m.whileReading(() => {
    m.pass(1_500); // past the middle of a two-second read
    m.add(10, { chatId: "a", load: 1, mem: 300 * MB });
    m.pass(500);
  });
  await m.sweep();
  m.whileReading();
  const chat = find(await m.report({ groupBy: "chat" }), "a").totals;
  expect(chat).toMatchObject({ coreMs: 500, peakCores: 1, avgCores: 1 });
  const [process] = (await m.report({ groupBy: "process", chatIds: ["a"] })).groups;
  expect(process!.totals).toMatchObject({ coreMs: 500, peakCores: 1 });
});

it("adds up short commands in different chats as the time they took, not as if they ran at once", async () => {
  const m = machine();
  await m.sweep();
  for (const [i, chatId] of ["a", "b", "c", "a", "b", "c"].entries()) {
    m.pass(6_000);
    m.add(100 + i, { chatId, load: 1 });
    m.pass(4_000);
    await m.sweep();
    m.exit(100 + i);
  }
  const { totals } = find(await m.report({ groupBy: "role" }), "other");
  const own = find(await m.report({ groupBy: "chat" }), "a").totals;
  expect(own).toMatchObject({ coreMs: 8_000, observedMs: 8_000, peakCores: 1 });
  // The server is `dispatch`, so these six are all there is to the role.
  expect(totals).toMatchObject({ coreMs: 24_000, observedMs: 24_000, peakCores: 1, peakMemBytes: 100 * MB, peakProcs: 1 });
});

describe("parked time", () => {
  it("is what a chat burned with no turn running at either end of the reading", async () => {
    const m = machine();
    m.add(10, { chatId: "a", load: 1 });
    m.turns.add("a");
    await m.sweep();
    await m.run(MINUTE);
    m.turns.delete("a");
    await m.run(2 * MINUTE);
    const { totals } = find(await m.report({ groupBy: "chat" }), "a");
    // The ten seconds in which the turn ended count as the turn's.
    expect(totals).toMatchObject({ coreMs: 180_000, parkedCoreMs: 110_000 });
  });

  it("leaves out a turn that began and ended between two sweeps", async () => {
    const m = machine();
    m.add(10, { chatId: "a", load: 1 });
    await m.sweep();
    await m.run(MINUTE);
    m.sawTurn("a");
    await m.run(MINUTE);
    const { totals } = find(await m.report({ groupBy: "chat" }), "a");
    // Its own ten seconds, and the ten after: it may have been running when those began.
    expect(totals).toMatchObject({ coreMs: 120_000, parkedCoreMs: 100_000 });
  });

  it("is never counted for what no chat owns", async () => {
    const m = machine();
    m.set(1, { load: 1 });
    await m.sweep();
    await m.run(MINUTE);
    expect(find(await m.report({ groupBy: "chat" }), "").totals).toMatchObject({ coreMs: 60_000, parkedCoreMs: 0 });
  });
});

describe("gaps", () => {
  it("are null, and a chat with nothing running while it was recorded is zero", async () => {
    const m = machine();
    m.add(10, { chatId: "a", load: 1 });
    await m.sweep();
    await m.run(2 * MINUTE);
    m.exit(10);
    await m.run(2 * MINUTE);
    m.pass(10 * MINUTE); // asleep
    await m.sweep();
    await m.run(2 * MINUTE);
    const r = await m.report({ groupBy: "chat" });
    expect(r.machine.map((p) => p.cores)).toEqual([1, 1, 0, 0, ...Array(10).fill(null), 0, 0]);
    expect(find(r, "a").series.map((p) => p.procs)).toEqual([1, 1, 0, 0, ...Array(10).fill(null), 0, 0]);
    expect(find(r, "a").totals.observedMs).toBe(2 * MINUTE);
  });

  it("do not come from a failed read the next one makes up for", async () => {
    const m = machine();
    m.add(10, { chatId: "a", load: 1 });
    await m.sweep();
    await m.run(MINUTE);
    m.fail(true);
    await m.run(30_000);
    m.fail(false);
    await m.run(30_000);
    expect(find(await m.report({ groupBy: "chat" }), "a").totals.coreMs).toBe(120_000);
  });

  it("are left by a restart, which loses nothing recorded before it", async () => {
    const m = machine();
    m.add(10, { chatId: "a", load: 1 });
    m.add(11, { chatId: "a", load: 1 });
    await m.sweep();
    await m.run(90_000);
    m.restart();
    m.exit(11);
    m.pass(60_000);
    await m.sweep();
    await m.run(90_000);
    expect(find(await m.report({ groupBy: "chat" }), "a").totals.coreMs).toBe(270_000);
    const procs = await m.report({ groupBy: "process", chatIds: ["a"] });
    expect(find(procs, `10:${T0}`).totals.coreMs).toBe(180_000);
    expect(find(procs, `11:${T0}`)).toMatchObject({ endedAt: T0 + 90_000, totals: { coreMs: 90_000 } });
  });
});

it("knows a process again after a restart that reads its start time a little differently", async () => {
  const m = machine();
  m.add(10, { chatId: "a", load: 1 });
  await m.sweep();
  await m.run(MINUTE);
  m.restart();
  m.set(10, { startedAt: T0 + 700 });
  await m.sweep();
  await m.run(MINUTE);
  m.restart();
  await m.sweep();
  await m.run(10_000);
  const { groups } = await m.report({ groupBy: "process", chatIds: ["a"] });
  expect(groups).toHaveLength(1);
  expect(groups[0]).toMatchObject({ key: `10:${T0 + 700}`, totals: { coreMs: 130_000 } });
  expect(groups[0]!.endedAt).toBeUndefined();
});

it("says which project a chat is in before the chat has ever been saved", async () => {
  const m = machine();
  await m.sweep();
  await m.run(20_000); // the first save
  m.add(10, { chatId: "c", load: 1 });
  await m.run(20_000);
  expect(find(await m.report({ groupBy: "chat" }), "c").projectId).toBe("p2");
});

describe("processes that have exited", () => {
  it("are kept only if they used enough to matter", async () => {
    const m = machine();
    m.add(10, { chatId: "a", load: 1 });
    m.add(11, { chatId: "a", load: 0.01 });
    await m.sweep();
    await m.run(MINUTE);
    m.exit(10);
    m.exit(11);
    await m.run(MINUTE);
    const { groups } = await m.report({ groupBy: "process", chatIds: ["a"] });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ key: `10:${T0}`, endedAt: T0 + MINUTE, totals: { coreMs: 60_000, peakCores: 1 } });
  });

  it("count only for the part of their life inside the window", async () => {
    const m = machine();
    m.add(10, { chatId: "a", load: 1 });
    await m.sweep();
    await m.run(4 * MINUTE);
    m.exit(10);
    await m.run(MINUTE);
    const r = await m.report({ groupBy: "process", chatIds: ["a"], from: T0 + 3 * MINUTE });
    expect(r.groups[0]!.totals).toMatchObject({ coreMs: 60_000, observedMs: 60_000 });
  });
});

describe("a deleted chat", () => {
  it("still counts for the project it was in", async () => {
    const m = machine();
    m.add(10, { chatId: "b", load: 1 });
    await m.sweep();
    await m.run(MINUTE);
    m.projects.delete("b");
    m.restart();
    await m.sweep();
    await m.run(MINUTE);
    expect(find(await m.report({ groupBy: "project" }), "p1").totals.coreMs).toBe(120_000);
  });
});

describe("the hourly totals", () => {
  /** Three hours with a little of everything in them. */
  async function threeHours() {
    const m = machine();
    m.add(10, { chatId: "a", load: 0.5, mem: 200 * MB });
    m.add(20, { chatId: "b", origin: "mcp:x", load: 0.1, mem: 80 * MB });
    await m.sweep();
    await m.run(50 * MINUTE);
    m.add(21, { chatId: "b", load: 3, mem: 700 * MB });
    m.turns.add("b");
    await m.run(25 * MINUTE);
    m.exit(21);
    m.turns.clear();
    m.add(30, { chatId: "c", load: 1 });
    await m.run(105 * MINUTE + 20_000);
    return m;
  }

  it.each([
    { groupBy: "chat" }, { groupBy: "project" }, { groupBy: "role" },
    { groupBy: "role", projectId: "p1" }, { groupBy: "chat", projectId: "p1" }, { groupBy: "role", chatIds: ["b"] },
    { groupBy: "project", chatIds: ["a", "b"] },
  ] satisfies Partial<UsageQuery>[])("give what the minutes give: %o", async (q) => {
    const m = await threeHours();
    // Points a minute or two apart are read from minutes, an hour apart from hours.
    const fine = await m.report({ ...q, buckets: 200 });
    const coarse = await m.report({ ...q, buckets: 4 });
    expect([fine.bucketMs, coarse.bucketMs]).toEqual([MINUTE, HOUR]);
    expect(coarse.groups.map((g) => g.key)).toEqual(fine.groups.map((g) => g.key));
    for (const [i, g] of fine.groups.entries()) {
      for (const [name, value] of Object.entries(g.totals)) {
        // Averages are stored in whole KiB, so they may differ in the seventh digit.
        const ratio = coarse.groups[i]!.totals[name as keyof typeof g.totals]! / (value || 1);
        expect(ratio, `${g.key} ${name}`).toBeCloseTo(value ? 1 : 0, name.endsWith("At") ? 12 : 5);
      }
    }
  });

  /** Two chats of one project that take turns: half an hour each. */
  async function takingTurns() {
    const m = machine();
    m.add(10, { chatId: "a", load: 1, mem: 1_000 * MB });
    await m.sweep();
    await m.run(30 * MINUTE);
    m.exit(10);
    m.add(20, { chatId: "b", load: 1, mem: 1_000 * MB });
    await m.run(60 * MINUTE);
    m.exit(20);
    await m.run(40 * MINUTE);
    return m;
  }
  const inTurn = { groupBy: "project", chatIds: ["a", "b"], from: T0, to: T0 + 2 * HOUR, buckets: 2 } satisfies UsageQuery;

  it("do not make two chats out of two that took turns", async () => {
    const m = await takingTurns();
    const { totals } = find(await m.report(inTurn), "p1");
    expect(totals).toMatchObject({ coreMs: 90 * MINUTE, observedMs: 90 * MINUTE, avgCores: 1, peakMemBytes: 1_000 * MB });
    expect(totals.peakCores).toBeCloseTo(1);
  });

  it("claim no more than is certain of several chats once the minutes are gone", async () => {
    const m = await takingTurns();
    m.pass(FINE_RETENTION_MS + DAY);
    await m.sweep();
    await m.run(HOUR);
    const { totals } = find(await m.report(inTurn), "p1");
    expect(totals).toMatchObject({ coreMs: 90 * MINUTE, observedMs: 90 * MINUTE, avgCores: 1, peakMemBytes: 1_000 * MB });
    expect(totals.peakCores).toBeCloseTo(1);
    expect(totals.peakProcs).toBe(1);
  });

  it("stay when the minutes are pruned", async () => {
    const m = await threeHours();
    const before = find(await m.report({ groupBy: "project", to: T0 + 3 * HOUR, buckets: 3 }), "p1").totals;
    m.pass(FINE_RETENTION_MS + DAY);
    await m.sweep();
    await m.run(HOUR);
    expect(db.prepare("SELECT COUNT(*) AS n FROM resource_fine WHERE t < ?").get(m.now() - DAY)).toEqual({ n: 0 });
    const r = await m.report({ groupBy: "project", to: T0 + 3 * HOUR, buckets: 200 });
    expect(r.bucketMs).toBe(HOUR);
    expect(r.recordedSince).toBe(T0);
    expect(find(r, "p1").totals).toEqual(before);
  });
});

it("stores nothing a command line could have put there", async () => {
  const m = machine();
  m.add(10, { chatId: "a", load: 1, mem: 500 * MB });
  m.set(10, { commandLine: "node server.js --token=xxxxxxxx" });
  await m.sweep();
  await m.run(2 * MINUTE);
  const r = await m.report({ groupBy: "process" });
  m.restart();
  const stored = db.prepare("SELECT * FROM resource_process").all();
  expect(stored.length).toBeGreaterThan(0);
  expect(JSON.stringify([r, stored])).not.toContain("xxxxxxxx");
});

it("lists the biggest processes by core time, with room for the ones that only held memory", async () => {
  const m = machine();
  for (let i = 0; i < 230; i++) m.add(1_000 + i, { chatId: "a", load: 0.001 * (i + 1), mem: (i < 10 ? 900 : 10) * MB });
  await m.sweep();
  await m.run(MINUTE);
  const r = await m.report({ groupBy: "process", chatIds: ["a"] });
  expect(r.groups).toHaveLength(200);
  expect(r.omitted).toBe(30);
  const used = r.groups.map((g) => g.totals.coreMs);
  expect(used).toEqual([...used].sort((a, b) => b - a));
  expect(r.groups.filter((g) => g.totals.peakMemBytes > 500 * MB)).toHaveLength(10);
});
