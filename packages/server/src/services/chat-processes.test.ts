import { describe, it, expect, vi } from "vitest";
import { ChatProcessService } from "./chat-processes.js";
import { ProcessTracker } from "./process-tracker.js";
import type { ProcRow } from "./processes.js";

/**
 * A process table shaped like the real one: the session subprocess hangs off the
 * server, and every MCP server hangs off the session.
 *
 *   1 server
 *   ├── 10 claude (chat-a)   ├── 11 playwright  ├── 12 ssh-mcp
 *   ├── 20 claude (chat-b)   └── 21 ssh-mcp
 *   └── 30 powershell (chat-a's background shell) └── 31 node (its dev server)
 */
const TABLE: ProcRow[] = [
  { pid: 1, ppid: 0, name: "node.exe" },
  { pid: 10, ppid: 1, name: "claude.exe", startedAt: 100 },
  { pid: 11, ppid: 10, name: "node.exe", startedAt: 110 },
  { pid: 12, ppid: 10, name: "node.exe", startedAt: 120 },
  { pid: 20, ppid: 1, name: "claude.exe", startedAt: 200 },
  { pid: 21, ppid: 20, name: "node.exe", startedAt: 210 },
  { pid: 30, ppid: 1, name: "powershell.exe", startedAt: 300 },
  { pid: 31, ppid: 30, name: "node.exe", startedAt: 310 },
];

/**
 * A fake machine: a process table plus a set of pids that are alive. Stopping a
 * session or killing a shell removes its whole subtree, the way a real
 * tree-kill does — unless the test marks a pid as surviving it.
 */
function machine(opts: { survivors?: number[] } = {}) {
  let table = [...TABLE];
  const live = new Set(table.map((r) => r.pid));
  const survivors = new Set(opts.survivors ?? []);
  let sessions = new Map([
    ["chat-a", 10],
    ["chat-b", 20],
  ]);
  let shells = [{ chatId: "chat-a", pid: 30, name: "server", terminalId: "t-30" }];
  let reads = 0;
  let failReads = false;
  const killSubtree = (root: number) => {
    const stack = [root];
    while (stack.length) {
      const pid = stack.pop()!;
      for (const r of table) if (r.ppid === pid) stack.push(r.pid);
      if (!survivors.has(pid)) live.delete(pid);
    }
    table = table.filter((r) => live.has(r.pid));
  };
  const tracker = new ProcessTracker({
    read: async () => {
      reads += 1;
      // A failed read (CIM timeout, dead worker) comes back empty.
      if (failReads) return [];
      return table.filter((r) => live.has(r.pid));
    },
    sessionPids: () => sessions,
    terminals: { livePids: () => shells },
    intervalMs: 0,
  });
  const killPids = vi.fn(async (pids: number[]) => {
    for (const pid of pids) {
      live.delete(pid);
      table = table.filter((r) => r.pid !== pid);
    }
    return pids.map((pid) => ({ pid, ok: true }));
  });
  const svc = new ChatProcessService({
    tracker,
    killShells: async (chatId) => {
      for (const s of shells.filter((s) => s.chatId === chatId)) killSubtree(s.pid);
      shells = shells.filter((s) => s.chatId !== chatId);
    },
    killPids,
    alive: (pid) => live.has(pid),
  });
  const stop = vi.fn(async (chatId: string) => {
    const pid = sessions.get(chatId);
    if (pid) killSubtree(pid);
    sessions = new Map([...sessions].filter(([id]) => id !== chatId));
  });
  return {
    svc,
    tracker,
    stop,
    killPids,
    reads: () => reads,
    /** Make every table read from now on fail. */
    failReads: () => (failReads = true),
    /** Swap a pid for an unrelated process — what Windows does with a freed id. */
    recycle: (pid: number) => {
      table = table.map((r) => (r.pid === pid ? { pid, ppid: 1, name: "explorer.exe", startedAt: 9_999_999 } : r));
    },
  };
}

describe("ChatProcessService.counts", () => {
  it("splits a chat into its session tree and its shells", async () => {
    const m = machine();
    expect((await m.svc.counts()).byChat).toEqual({
      "chat-a": { session: 3, shells: 2 },
      "chat-b": { session: 2, shells: 0 },
    });
  });

  it("reads the tracker's latest sweep instead of scanning per call", async () => {
    const m = machine();
    await m.svc.counts();
    await m.svc.counts();
    expect(m.reads()).toBe(1);
  });
});

describe("ChatProcessService.release", () => {
  it("stops the session, kills the shells, and scans NOTHING when nothing survives", async () => {
    const m = machine();
    await m.tracker.sweep();
    const before = m.reads();
    const res = await m.svc.release(["chat-a"], m.stop);
    expect(m.stop).toHaveBeenCalledWith("chat-a");
    expect(res).toEqual({ freed: 5, orphans: 0, spared: 0 });
    // The whole point: no process-table read on the happy path.
    expect(m.reads()).toBe(before);
    expect(m.killPids).not.toHaveBeenCalled();
  });

  it("drops the reaped pids from the snapshot at once, so the next count shows it", async () => {
    const m = machine();
    await m.tracker.sweep();
    await m.svc.release(["chat-a"], m.stop);
    expect((await m.svc.counts()).byChat).toEqual({ "chat-b": { session: 2, shells: 0 } });
  });

  it("kills an orphan that outlived the session stop, after one fresh sweep", async () => {
    // 11 (an MCP server) escaped the session's teardown.
    const m = machine({ survivors: [11] });
    await m.tracker.sweep();
    const before = m.reads();
    const res = await m.svc.release(["chat-a"], m.stop);
    expect(m.reads()).toBe(before + 1);
    expect(m.killPids).toHaveBeenCalledWith([11]);
    expect(res).toEqual({ freed: 5, orphans: 1, spared: 0 });
  });

  it("never kills a pid that was recycled onto another process since the snapshot", async () => {
    const m = machine({ survivors: [11] });
    await m.tracker.sweep();
    m.recycle(11);
    const res = await m.svc.release(["chat-a"], m.stop);
    expect(m.killPids).not.toHaveBeenCalled();
    expect(res.orphans).toBe(0);
  });

  it("kills NO orphan when the fresh sweep's read failed — the old snapshot proves nothing", async () => {
    // The failed sweep hands back the previous snapshot; matching a captured
    // row against the snapshot it was captured from would pass a recycled pid.
    const m = machine({ survivors: [11] });
    await m.tracker.sweep();
    m.recycle(11);
    m.failReads();
    const res = await m.svc.release(["chat-a"], m.stop);
    expect(m.killPids).not.toHaveBeenCalled();
    expect(res.orphans).toBe(0);
  });

  it("releases every chat in a branch, and one failing stop does not spare the rest", async () => {
    const m = machine();
    await m.tracker.sweep();
    m.stop.mockImplementationOnce(async () => {
      throw new Error("wedged");
    });
    await m.svc.release(["chat-a", "chat-b"], m.stop);
    expect(m.stop).toHaveBeenCalledTimes(2);
    expect((await m.svc.counts()).byChat["chat-b"]).toBeUndefined();
  });

  it("takes a first sweep when none has landed yet", async () => {
    const m = machine();
    const res = await m.svc.release(["chat-b"], m.stop);
    expect(res.freed).toBe(2);
  });
});

/**
 * A chat holding one of everything: a session, a terminal that opened an editor,
 * a sub-app, a detached leftover, and an update it started.
 *
 * Kills go through fakes that do what the real ones do: a handle kill takes the
 * whole tree unless it is handed another way, `killEach` takes exactly its pids.
 */
function everything(over: Partial<Record<number, Partial<ProcRow>>> = {}) {
  const owner = (origin?: string) => ({ chatId: "a", instanceId: "me", origin });
  const base: ProcRow[] = [
    { pid: 1, ppid: 0, name: "node.exe" },
    { pid: 10, ppid: 1, name: "claude.exe" },
    { pid: 11, ppid: 10, name: "node.exe" },
    { pid: 20, ppid: 1, name: "powershell.exe" },
    { pid: 21, ppid: 20, name: "conhost.exe" },
    { pid: 22, ppid: 20, name: "node.exe" },
    { pid: 23, ppid: 20, name: "Code.exe", windowed: true },
    { pid: 24, ppid: 23, name: "Code.exe" },
    { pid: 30, ppid: 1, name: "cmd.exe" },
    { pid: 31, ppid: 30, name: "node.exe" },
    { pid: 40, ppid: 999, name: "node.exe", owner: owner("terminal:web") },
    { pid: 50, ppid: 998, name: "node.exe", owner: owner(), commandLine: "node tools/app/upgrade.mjs --swap" },
    { pid: 51, ppid: 50, name: "python.exe" },
    { pid: 60, ppid: 1, name: "claude.exe" },
  ];
  let table = base.map((r): ProcRow => ({ startedAt: r.pid * 1_000, windowed: false, ...r, ...over[r.pid] }));
  let failing = false;
  /** What the terminals were told was being stopped, and then what was gone. */
  const told: unknown[] = [];
  let sessions = new Map([["a", 10], ["b", 60]]);
  let shells = [{ chatId: "a", pid: 20, name: "web", terminalId: "t" }];
  let apps = [{ chatId: "a", pid: 30, name: "api" }];
  const alive = (pid: number) => table.some((r) => r.pid === pid);
  const kill = (pids: number[]) => (table = table.filter((r) => !pids.includes(r.pid)));
  const killTree = (root: number): void => {
    for (const r of table.filter((r) => r.ppid === root)) killTree(r.pid);
    kill([root]);
  };
  const tracker = new ProcessTracker({
    read: async () => (failing ? [] : [...table]),
    sessionPids: () => sessions,
    terminals: { livePids: () => shells },
    subApps: { livePids: () => apps },
    instanceId: () => "me",
    serverPid: 1,
    intervalMs: 0,
  });
  const svc = new ChatProcessService({
    tracker,
    killShells: async (_id, killTreeFor) => {
      shells = [];
      await (killTreeFor?.(20) ?? (async (pid: number) => killTree(pid)))(20);
      kill([20]); // the handle's own kill, which always follows
    },
    stopSubApps: async (_id, killTreeFor) => {
      apps = [];
      await (killTreeFor?.(30) ?? (async (pid: number) => killTree(pid)))(30);
    },
    killPids: async (pids) => pids.map((pid) => (killTree(pid), { pid, ok: true })),
    killEach: async (pids) => void kill(pids),
    stopping: (stopped) => {
      told.push(stopped);
      return (gone) => told.push([...gone]);
    },
    alive,
  });
  // A runtime that exits without taking its children with it.
  const stop = async () => {
    kill([10]);
    sessions = new Map([["b", 60]]);
  };
  return {
    tracker,
    svc,
    told,
    kill,
    stop,
    left: () => table.map((r) => r.pid),
    failReads: () => (failing = true),
    add: (r: ProcRow) => table.push(r),
    reopen: (pid: number) => (sessions = new Map([["a", pid], ["b", 60]])),
  };
}

describe("release: everything", () => {
  it("stops all of it, and spares the program with a window, what is under it, and the updater", async () => {
    const m = everything();
    const res = await m.svc.release(["a"], m.stop, "everything");
    // conhost (21) goes by itself once the last program on its console does.
    expect(m.left()).toEqual([1, 21, 23, 24, 50, 51, 60]);
    expect(res.spared).toBe(4);
    expect(res.orphans).toBe(2); // the MCP server and the leftover
  });

  it("takes the terminal down through its handle when there is nothing under it to spare", async () => {
    const m = everything({ 23: { windowed: false } });
    await m.svc.release(["a"], m.stop, "everything");
    expect(m.left()).toEqual([1, 50, 51, 60]);
  });

  it("sees a window opened since the last sweep", async () => {
    const m = everything();
    await m.tracker.sweep();
    m.add({ pid: 25, ppid: 20, name: "notepad.exe", startedAt: 25_000, windowed: true });
    await m.svc.release(["a"], m.stop, "everything");
    expect(m.left()).toContain(25);
  });

  it("kills a child started while it ran, but not a session the chat has opened since", async () => {
    const m = everything();
    await m.svc.release(
      ["a"],
      async () => {
        await m.stop();
        m.add({ pid: 70, ppid: 11, name: "node.exe", startedAt: 70_000, windowed: false });
        m.add({ pid: 80, ppid: 1, name: "claude.exe", startedAt: 80_000, windowed: false });
        m.reopen(80);
      },
      "everything",
    );
    expect(m.left()).not.toContain(70);
    expect(m.left()).toContain(80);
    // Gone from what the next count reads, too.
    expect(m.tracker.owned("a").map((r) => r.pid)).not.toContain(70);
  });

  it("leaves a leftover alone where windows cannot be seen", async () => {
    const m = everything({ 40: { windowed: undefined }, 11: { windowed: undefined } });
    await m.svc.release(["a"], m.stop, "everything");
    expect(m.left()).toContain(40);
    expect(m.left()).not.toContain(11);
  });

  it("kills nothing by number when the table cannot be read again", async () => {
    const m = everything();
    await m.tracker.sweep();
    m.failReads();
    await m.svc.release(["a"], m.stop, "everything");
    // The shell, by handle; its dev server and the leftover wait for a good read.
    expect(m.left()).toEqual(expect.arrayContaining([11, 22, 23, 40, 50]));
    expect(m.left()).not.toContain(20);
  });

  it("does not take a whole tree down on an old reading, which cannot know of a window opened since", async () => {
    const m = everything({ 23: { windowed: false } });
    await m.tracker.sweep();
    m.failReads();
    m.add({ pid: 25, ppid: 20, name: "notepad.exe", startedAt: 25_000, windowed: true });
    await m.svc.release(["a"], m.stop, "everything");
    expect(m.left()).toContain(25);
    expect(m.left()).not.toContain(20);
    expect(m.left()).not.toContain(30);
  });
});

describe("release: attached", () => {
  it("waits for a kill to land before counting, so nothing it killed is still shown", async () => {
    const rows: ProcRow[] = [
      { pid: 1, ppid: 0, name: "node" },
      { pid: 10, ppid: 1, name: "claude", startedAt: 10 },
      { pid: 11, ppid: 10, name: "node", startedAt: 11 },
    ];
    let dead = new Set<number>();
    let sessions = new Map([["a", 10]]);
    const tracker = new ProcessTracker({
      read: async () => rows.filter((r) => !dead.has(r.pid)),
      sessionPids: () => sessions,
      intervalMs: 0,
    });
    await tracker.sweep();
    const svc = new ChatProcessService({
      tracker,
      killShells: () => {},
      // SIGTERM: accepted now, acted on shortly.
      killPids: async (pids) => {
        setTimeout(() => (dead = new Set([...dead, ...pids])), 60);
        return pids.map((pid) => ({ pid, ok: true }));
      },
      alive: (pid) => !dead.has(pid),
    });
    const res = await svc.release(["a"], async () => {
      dead = new Set([10]);
      sessions = new Map();
    });
    expect(res).toEqual({ freed: 2, orphans: 1, spared: 0 });
    expect((await svc.counts()).byChat).toEqual({});
  });

  it("leaves sub-apps and detached leftovers running", async () => {
    const m = everything();
    await m.svc.release(["a"], m.stop);
    expect(m.left()).toEqual(expect.arrayContaining([30, 31, 40, 50, 51, 60]));
    for (const pid of [10, 11, 20, 22]) expect(m.left()).not.toContain(pid);
  });

  it("stops a Codex chat's MCP servers, and not the app-server or another chat's", async () => {
    const m = everything();
    const mcp = (pid: number, chatId: string): ProcRow => ({
      pid,
      ppid: 70,
      name: "node.exe",
      startedAt: pid * 1_000,
      owner: { chatId, instanceId: "me", origin: "mcp:ssh" },
    });
    m.add({ pid: 70, ppid: 1, name: "codex.exe", commandLine: "codex.exe app-server", startedAt: 70_000 });
    m.add(mcp(71, "a"));
    m.add(mcp(72, "b"));
    await m.svc.release(["a"], m.stop);
    expect(m.left()).toEqual(expect.arrayContaining([70, 72]));
    expect(m.left()).not.toContain(71);
  });
});

describe("stopProcesses", () => {
  it("stops exactly the one it is given, and leaves what it started running", async () => {
    const m = everything();
    await m.tracker.sweep();
    expect(await m.svc.stopProcesses(["10:10000"])).toEqual({ stopped: ["10:10000"], failed: [] });
    expect(m.left()).not.toContain(10);
    expect(m.left()).toContain(11);
  });

  it("matches nothing once the pid is another process", async () => {
    const m = everything();
    await m.tracker.sweep();
    expect(await m.svc.stopProcesses(["10:9000", "999:1"])).toEqual({
      stopped: [],
      failed: ["10:9000", "999:1"].map((id) => ({ id, error: "It is not running any more." })),
    });
    expect(m.left()).toContain(10);
  });

  it("never stops the server, the updater, a window, or what is under one", async () => {
    const m = everything();
    m.add({ pid: 70, ppid: 11, name: "Code.exe", startedAt: 70_000, windowed: true });
    m.add({ pid: 71, ppid: 70, name: "node", startedAt: 71_000 });
    await m.tracker.sweep();
    const ids = ["1:1000", "70:70000", "71:71000", "50:50000"];
    expect(await m.svc.stopProcesses(ids)).toEqual({ stopped: [], failed: [
      { id: "1:1000", error: "It is part of Dispatch itself." },
      { id: "70:70000", error: "It has a window open, or was started by something that does." },
      { id: "71:71000", error: "It has a window open, or was started by something that does." },
      { id: "50:50000", error: "It is updating Dispatch." },
    ] });
    expect(m.left()).toEqual(expect.arrayContaining([1, 50, 70, 71]));
  });

  it("spares what runs under a window or an update no chat owns", async () => {
    const m = everything();
    m.add({ pid: 80, ppid: 1, name: "node.exe", startedAt: 80_000, commandLine: "node tools/app/upgrade.mjs" });
    m.add({ pid: 81, ppid: 80, name: "node.exe", startedAt: 81_000 });
    m.add({ pid: 90, ppid: 1, name: "electron.exe", startedAt: 90_000, windowed: true });
    m.add({ pid: 91, ppid: 90, name: "electron.exe", startedAt: 91_000 });
    m.add({ pid: 95, ppid: 1, name: "node.exe", startedAt: 95_000 });
    await m.tracker.sweep();
    const res = await m.svc.stopProcesses(["80:80000", "81:81000", "90:90000", "91:91000", "95:95000"]);
    expect(res.stopped).toEqual(["95:95000"]);
    expect(m.left()).toEqual(expect.arrayContaining([80, 81, 90, 91]));
  });

  it("stops a leftover somebody picked where nothing says what has a window", async () => {
    const m = everything({ 40: { windowed: undefined } });
    await m.tracker.sweep();
    expect(await m.svc.stopProcesses(["40:40000"])).toEqual({ stopped: ["40:40000"], failed: [] });
  });

  it("stops nothing when the process table cannot be read", async () => {
    const m = everything();
    await m.tracker.sweep();
    m.failReads();
    expect(await m.svc.stopProcesses(["10:10000"])).toEqual({
      stopped: [],
      failed: [{ id: "10:10000", error: "The process list could not be read, so nothing was stopped." }],
    });
    expect(m.left()).toContain(10);
  });

  it("tells the terminals which of theirs is going, before and after", async () => {
    const m = everything();
    await m.tracker.sweep();
    await m.svc.stopProcesses(["22:22000", "40:40000", "11:11000", "31:31000"]);
    expect(m.told).toEqual([
      [
        { chatId: "a", terminal: "web", pid: 22, ppid: 20, startedAt: 22_000 },
        { chatId: "a", terminal: "web", pid: 40, ppid: 999, startedAt: 40_000 },
      ],
      [22, 40, 11, 31],
    ]);
  });

  it("tells them for a kill by pid too, and lets its failure through", async () => {
    const m = everything();
    await m.tracker.sweep();
    await expect(m.svc.onPurpose([22], async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(m.told).toEqual([[{ chatId: "a", terminal: "web", pid: 22, ppid: 20, startedAt: 22_000 }], []]);
  });

  it("waits for what was signalled to go before saying what is gone", async () => {
    const m = everything();
    await m.tracker.sweep();
    await m.svc.onPurpose([22], async () => void setTimeout(() => m.kill([22]), 60));
    expect(m.told.at(-1)).toEqual([22]);
  });

  it("does not let an agent stop the runtime it is asking from", async () => {
    const m = everything();
    await m.tracker.sweep();
    expect(await m.svc.stopProcesses(["10:10000"], "a")).toEqual({ stopped: [], failed: [{ id: "10:10000", error: "It is the agent itself." }] });
    expect(m.left()).toContain(10);
  });

  it("refuses another chat's process when limited to one chat", async () => {
    const m = everything();
    await m.tracker.sweep();
    expect(await m.svc.stopProcesses(["60:60000", "11:11000"], "a")).toEqual({
      stopped: ["11:11000"],
      failed: [{ id: "60:60000", error: "It does not belong to this chat." }],
    });
    expect(m.left()).toContain(60);
  });
});
