import { describe, expect, it } from "vitest";
import type { OwnedProcess, TrackedProcess, UsageGroup, UsageQuery, UsageReport } from "@dispatch/shared";
import type { ManagerMcpContext } from "./manager-mcp.js";
import { createResourceTools, type ManagerMcpResources } from "./resource-tools.js";

const NOW = Date.UTC(2027, 0, 2, 12);
const MB = 1024 ** 2;
const HOUR = 3_600_000;

const proc = (pid: number, over: Partial<OwnedProcess>): OwnedProcess => ({
  id: `${pid}:1`, pid, ppid: 1, name: "node.exe", startedAt: NOW - 90_000, role: "other", memBytes: 100 * MB, cpuPct: 10,
  chatId: "me", match: "ancestor", ...over,
});

const group = (key: string, coreHours: number, over: Partial<UsageGroup> = {}): UsageGroup => ({
  key, series: [], ...over,
  totals: {
    coreMs: coreHours * HOUR, parkedCoreMs: 0, observedMs: 2 * HOUR, avgCores: coreHours / 2, peakCores: 3, peakCoresAt: NOW - HOUR,
    avgMemBytes: 1, peakMemBytes: 2_048 * MB, peakMemAt: NOW - HOUR, peakProcs: 4,
  },
});

function setup(over: Partial<ManagerMcpResources> & { owned?: OwnedProcess[]; unowned?: TrackedProcess[]; groups?: (q: UsageQuery) => UsageGroup[]; since?: number | null } = {}) {
  const queries: UsageQuery[] = [];
  const stopped: (readonly string[])[] = [];
  const resources: ManagerMcpResources = {
    projectId: "p1",
    reading: async () => ({
      at: NOW, memory: "private", windowMs: 10_000, unowned: over.unowned ?? [],
      owned: over.owned ?? [
        proc(10, { role: "runtime", name: "claude.exe", cpuPct: 5 }),
        proc(11, { role: "browser", label: "playwright", name: "chrome.exe", cpuPct: 150, memBytes: 900 * MB }),
        proc(20, { chatId: "kid", cpuPct: 40 }),
        proc(30, { chatId: "other", cpuPct: 300 }),
      ],
    }),
    machine: () => ({ busyCores: 11.8, cores: 28, totalBytes: 64 * 1024 * MB, usedBytes: 32 * 1024 * MB }),
    history: async (q) => {
      queries.push(q);
      return {
        from: q.from, to: q.to, bucketMs: HOUR, recordedSince: over.since === undefined ? q.from - 1 : over.since, memory: "private",
        groups: over.groups?.(q) ?? [], machine: [{ t: q.from, cores: 4, memBytes: 1, procs: 1 }, { t: q.from + 1, cores: null, memBytes: null, procs: null }],
      } satisfies UsageReport;
    },
    chats: async () => [
      { id: "me", title: "Mine", projectId: "p1" }, { id: "kid", title: "Child", projectId: "p1" }, { id: "other", title: "Other", projectId: "p2" },
    ],
    projects: async () => [{ id: "p1", name: "One" }, { id: "p2", name: "Two" }],
    family: async (id) => (id === "me" ? ["me", "kid"] : [id]),
    stop: async (ids) => {
      stopped.push(ids);
      return { stopped: ids.filter((id) => id === "11:1"), failed: ids.filter((id) => id !== "11:1").map((id) => ({ id, error: "It does not belong to this chat." })) };
    },
    ...over,
  };
  const tools = createResourceTools({ chatId: "me", now: () => NOW, resources } as unknown as ManagerMcpContext);
  const call = async (tool: "resourceUsage" | "stopProcesses", args: Record<string, unknown>) => {
    const r = await tools[tool].handler(args as never, {});
    return { isError: Boolean(r.isError), text: (r.content[0] as { text: string }).text };
  };
  return { call, queries, stopped };
}

describe("resource_usage", () => {
  it("answers for this chat unless told otherwise, biggest first, and reads no history unasked", async () => {
    const t = setup();
    const { text, isError } = await t.call("resourceUsage", {});
    expect(isError).toBe(false);
    expect(text).toContain('Chat "Mine" (me), now (CPU over the last 10s): 1.55 cores, 1000 MB, 2 processes.');
    expect(text).toContain("Machine: 11.8 of 28 cores busy, 32.0 GB of 64.0 GB in use.");
    expect(text).toContain("- 11:1 chrome.exe [browser playwright]: 1.50 cores, 900 MB, up 1m 30s");
    expect(text.indexOf("11:1")).toBeLessThan(text.indexOf("10:1"));
    expect(text).not.toContain("kid");
    expect(t.queries).toEqual([]);
  });

  it("covers a family, a project and the machine", async () => {
    const t = setup({ unowned: [{ ...proc(1, { role: "dispatch" }), chatId: undefined } as TrackedProcess] });
    const family = (await t.call("resourceUsage", { scope: "family" })).text;
    expect(family).toContain('Chat "Mine" (me) and the 1 under it, now (CPU over the last 10s): 1.95 cores');
    expect(family).toContain('- "Child" (kid): 0.40 cores');
    const project = (await t.call("resourceUsage", { scope: "project", id: "p2" })).text;
    expect(project).toContain('Project "Two" (p2), now (CPU over the last 10s): 3.00 cores');
    expect(project).not.toContain("Mine");
    const machine = (await t.call("resourceUsage", { scope: "machine" })).text;
    expect(machine).toContain("Everything Dispatch started, now (CPU over the last 10s): 5.05 cores");
    expect(machine).toContain("- no chat (Dispatch itself and what it shares): 0.10 cores");
  });

  it("adds totals, peaks and rankings over the hours asked for", async () => {
    const t = setup({
      groups: (q) => q.groupBy === "process"
        ? [group("11:1", 1, { label: "chrome.exe", role: "browser", part: "playwright", startedAt: NOW - HOUR, endedAt: NOW })]
        : [{ ...group(q.groupBy === "role" ? "browser" : "me", 3), ...(q.groupBy === "chat" && { chatId: "me" }) }],
    });
    const { text } = await t.call("resourceUsage", { hours: 24 });
    expect(t.queries.map((q) => q.groupBy).sort()).toEqual(["chat", "process", "role"]);
    expect(t.queries[0]).toMatchObject({ from: NOW - 24 * HOUR, to: NOW, chatIds: ["me"] });
    expect(text).toContain("Last 24h: 3.0 core-hours, 1.50 cores on average over 2h, peak 3.00 cores at ");
    expect(text).toContain("peak 2.0 GB at ");
    expect(text).toContain("- chrome.exe [browser playwright], ");
    expect(text).toMatch(/- browser: 3\.0 core-hours, 1\.50 cores on average over 2h, peak 3\.00 cores, peak 2\.0 GB$/m);
  });

  it("ranks projects and chats for the machine, next to what the whole machine did", async () => {
    const t = setup({
      groups: (q) => q.groupBy === "project" ? [group("p2", 3, { projectId: "p2" }), group("p1", 1, { projectId: "p1" })]
        : q.groupBy === "chat" ? [group("other", 3, { chatId: "other" }), group("", 1)] : [],
    });
    const { text } = await t.call("resourceUsage", { scope: "machine", hours: 168 });
    expect(t.queries[0]).not.toHaveProperty("chatIds");
    expect(text).toContain("4.0 core-hours used by Dispatch and its chats; the whole machine averaged 4.00 busy cores.");
    expect(text.indexOf('- "Two" (p2): 3.0')).toBeLessThan(text.indexOf('- "One" (p1): 1.0'));
    expect(text).toContain("- no chat (Dispatch itself and what it shares): 1.0 core-hours");
  });

  it("says when nothing was recorded, and not zero", async () => {
    expect((await setup({ since: null }).call("resourceUsage", { hours: 1 })).text).toContain("nothing has been recorded yet");
    expect((await setup({ owned: [] }).call("resourceUsage", { hours: 1 })).text).toMatch(/10s\): no processes\.[^]*no usage recorded/);
  });

  it("names a chat or project that does not exist", async () => {
    const t = setup();
    expect(await t.call("resourceUsage", { id: "nope" })).toMatchObject({ isError: true, text: expect.stringContaining('No chat "nope"') });
    expect(await t.call("resourceUsage", { scope: "project", id: "nope" })).toMatchObject({ isError: true });
  });

  it("gives the id of every process of a chat, for stop_processes", async () => {
    const many = Array.from({ length: 30 }, (_, i) => proc(1_000 + i, { memBytes: (100 - i) * MB, cpuPct: 0 }));
    const { text } = await setup({ owned: many }).call("resourceUsage", {});
    expect(text).toContain("- 18 more: 0.00 cores, ");
    for (const { id } of many) expect(text).toContain(`${id} node.exe [other]`);
  });

  it("stays short on a busy machine", async () => {
    const many = Array.from({ length: 400 }, (_, i) => proc(1_000 + i, { chatId: i % 2 ? "me" : "other" }));
    const t = setup({ owned: many, groups: () => Array.from({ length: 200 }, (_, i) => group(`g${i}`, 1)) });
    const { text } = await t.call("resourceUsage", { scope: "machine", hours: 24 });
    expect(text.length).toBeLessThan(7_000);
    expect(text).toContain("- 388 more: ");
    expect(text).toContain("- 192 more");
  });
});

describe("stop_processes", () => {
  it("says what stopped and why the rest did not", async () => {
    const t = setup();
    const { isError, text } = await t.call("stopProcesses", { ids: [" 11:1", "30:1"] });
    expect(isError).toBe(false);
    expect(text).toMatch(/^Stopped 11:1\.\n.*no message follows.*\nNot stopped: 30:1\. It does not belong to this chat\.$/);
    expect(t.stopped).toEqual([["11:1", "30:1"]]);
  });

  it("is an error when nothing stopped", async () => {
    expect((await setup().call("stopProcesses", { ids: ["30:1"] })).isError).toBe(true);
  });
});
