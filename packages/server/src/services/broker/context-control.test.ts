/**
 * Compacting a chat's context, clearing it, and holding a runtime to the limit in force. Driven through the broker,
 * with every step in order.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureLogs, type LogCapture } from "../../log.js";
import type { AppSettings } from "../../store/index.js";
import type { LiveSession } from "./live-session.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";
import { traceOf, type Trace } from "./trace.testkit.js";

// The default is a second, which these waits outlast on a machine that is busy.
vi.setConfig({ expect: { poll: { timeout: 10_000 } } });

let t: ScriptedBroker;
let trace: Trace;
let logs: LogCapture;
beforeEach(() => void (logs = captureLogs({ level: "warn" })));
afterEach(async () => {
  logs.restore();
  vi.restoreAllMocks();
  await t.dispose();
});

const init = { type: "init", sessionId: "s1", model: "m" } as const;
/** A runtime whose `/compact` and `/clear` are turns of their own. */
const asTurns = { controlTurns: true };
const live = (id = "c1") => (t.broker as unknown as { sessions: Map<string, LiveSession> }).sessions.get(id)!;
const settings = (change: Record<string, unknown>) => t.store.updateSettings((s) => ({ ...s, ...change }) as AppSettings);
const limitTo = (tokens: number | undefined, autoCompact: Record<string, unknown> = {}) =>
  settings({ harness: { contextLimits: { perChatTokens: tokens } }, autoCompact: { enabled: true, ...autoCompact } });
const warned = () => logs.records.filter((r) => r.scope === "broker" && r.level === "warn").map((r) => [r.msg, r.chatId, (r.err as Error).message]);
const notices = async () => (await t.rows("c1")).filter((r) => r.kind === "notice").map((r) => r.text);

async function traced(capabilities: Record<string, boolean> = {}): Promise<void> {
  t = await scriptedBroker({ capabilities });
  trace = traceOf(t);
}

/** A chat whose first turn is over and whose runtime is still there. */
async function idleChat(chat: Parameters<ScriptedBroker["start"]>[0] = {}): Promise<void> {
  await t.start(chat);
  await t.finish("c1", init);
  await trace.take();
}

/** A chat on the broker with no runtime behind it. */
async function coldChat(): Promise<void> {
  t.broker.create(await t.store.saveChat({
    id: "c1", projectId: "p1", title: "T", modeId: "auto", effort: "medium", model: "m", harness: "codex",
    worktrees: [], prs: [], createdAt: 1,
  } as never));
  await trace.take();
}

describe("compact", () => {
  it("is refused for a chat the broker does not have", async () => {
    await traced();
    await expect(t.broker.compact("nope")).rejects.toThrow("No live session for chat nope");
  });

  it("goes straight to a runtime that compacts on the side, and leaves the chat as it was", async () => {
    await traced();
    await idleChat();
    await t.broker.compact("c1", "  the PR\n number ");
    expect(await trace.take()).toEqual(['runtime compact "the PR\\n number"']);
    expect(await notices()).toEqual(["Compacting context — keep: the PR number"]);
    expect(t.broker.getStatus("c1")).toBe("idle");
  });

  it("keeps what the settings say to keep, unless something was asked for", async () => {
    await traced();
    await settings({ autoCompact: { enabled: true, instructions: "decisions" } });
    await idleChat();
    await t.broker.compact("c1");
    await t.broker.compact("c1", "   ");
    await t.broker.compact("c1", "the plan");
    expect(await trace.take()).toEqual(['runtime compact "decisions"', 'runtime compact "decisions"', 'runtime compact "the plan"']);
    await settings({ autoCompact: { enabled: true } });
    await t.broker.compact("c1");
    expect(await trace.take()).toEqual(["runtime compact"]);
    expect((await notices()).at(-1)).toBe("Compacting context…");
  });

  it("opens a turn of its own on a runtime that works that way", async () => {
    await traced(asTurns);
    await idleChat();
    await t.broker.compact("c1", "the plan");
    expect(await trace.take()).toEqual(['runtime compact "the plan"', "status running"]);
    expect(live()).toMatchObject({ turnOpen: true, outbox: [] });
  });

  it("joins a turn that is already running", async () => {
    await traced(asTurns);
    await t.start();
    await trace.take();
    await t.broker.compact("c1");
    expect(await trace.take()).toEqual(["runtime compact", "status running"]);
  });

  it.each([
    ["in words, where it compacts on the side", {}, "runtime send /compact the plan"],
    ["by its own call, where that is a turn", asTurns, 'runtime compact "the plan"'],
  ])("starts a chat that has no process and asks it %s", async (_how, capabilities, asked) => {
    await traced(capabilities);
    await coldChat();
    await t.broker.compact("c1", "the plan");
    await expect.poll(() => t.specs.length).toBe(1);
    expect(await trace.take()).toEqual(["status running", asked]);
  });

  it("says so when the turn it opened cannot compact", async () => {
    await traced(asTurns);
    await idleChat();
    vi.spyOn(t.runtime(), "compact").mockRejectedValueOnce(new Error("too short"));
    await t.broker.compact("c1");
    expect(await trace.take()).toEqual(["status running", "error: compact failed (too short)"]);
    expect(await notices()).toEqual(["Compacting context…", "compact failed: too short"]);
    expect(warned()).toEqual([["compact failed", "c1", "too short"]]);
  });

  it("says so when a runtime that compacts on the side refuses, and the chat goes on", async () => {
    await traced();
    await idleChat();
    vi.spyOn(t.runtime(), "compact").mockRejectedValueOnce(new Error("too short"));
    await t.broker.compact("c1");
    expect(await trace.take()).toEqual(["error: compact failed (too short)"]);
    expect(await notices()).toEqual(["Compacting context…", "compact failed: too short"]);
    expect(warned()).toEqual([["compact failed", "c1", "too short"]]);
    expect(t.broker.getStatus("c1")).toBe("idle");
    await t.broker.sendMessage("c1", "next");
    expect(await trace.take()).toEqual(["runtime send next", "status running"]);
  });

  it("is not reported as failed when what cut it off was the end of the session", async () => {
    await traced();
    await idleChat();
    let refuse!: (err: Error) => void;
    vi.spyOn(t.runtime(), "compact").mockReturnValueOnce(new Promise((_resolve, reject) => (refuse = reject)));
    await t.broker.compact("c1");
    await t.broker.stop("c1");
    await trace.take();
    refuse(new Error("connection disposed"));
    expect(await trace.take()).toEqual([]);
    expect(await notices()).toEqual(["Compacting context…"]);
  });

  // Codex can also take the request and fail while it compacts. That one is a turn of Codex's, and ends as a failed one.
  it("shows the reason when the runtime took it and failed later, and the next message goes through", async () => {
    await traced();
    await idleChat();
    await t.broker.compact("c1");
    t.runtime().emit({ type: "turn-end", ok: false, subtype: "failed", result: "stream disconnected" });
    await expect.poll(() => t.broker.getStatus("c1")).toBe("failed");
    expect((await t.rows("c1")).at(-1)).toMatchObject({ kind: "result", isError: true, result: "stream disconnected" });
    await trace.take();
    await t.broker.sendMessage("c1", "next");
    expect(await trace.take()).toEqual(["runtime send next", "status running"]);
  });
});

describe("the limit a new process is given", () => {
  it.each<[string, { enabled?: boolean; perModel: Record<string, number> }, number | undefined]>([
    ["the model's own over the chat-wide one", { perModel: { m: 90 } }, 90],
    ["the chat-wide one when no model matches", { perModel: { other: 90 } }, 180],
    ["none when auto-compact is off", { enabled: false, perModel: { m: 90 } }, undefined],
  ])("is %s", async (_what, autoCompact, limit) => {
    await traced();
    await limitTo(180, { window: 500, ...autoCompact });
    await t.start({ model: "m" });
    expect(t.specs[0]).toMatchObject({ autoCompact: autoCompact.enabled ?? true, autoCompactWindow: 500 });
    expect(t.specs[0]!.contextTokenLimit).toBe(limit);
    expect(live()).toMatchObject({ compactLimit: limit, compactWindowHint: 500 });
  });

  it("goes by the pick first, then by what the runtime says it runs", async () => {
    await traced();
    await limitTo(undefined, { perModel: { picked: 70, m: 90 } });
    await t.start();
    expect(t.specs[0]!.contextTokenLimit).toBeUndefined();
    // Nobody picked a model, so once the runtime has named its own, that one's row counts from here on.
    await t.finish("c1", init);
    await t.broker.sendMessage("c1", "next");
    await expect.poll(() => t.specs.length).toBe(2);
    expect(t.specs[1]!.contextTokenLimit).toBe(90);
    await t.finish("c1");
    await t.broker.setModel("c1", "picked");
    await t.broker.sendMessage("c1", "next");
    await expect.poll(() => t.specs.length).toBe(3);
    expect(t.specs[2]!.contextTokenLimit).toBe(70);
    // The runtime still calls it "m". The pick's row holds, so there is nothing to restart for.
    await t.finish("c1", init);
    expect(live()).toMatchObject({ modelOverride: "picked", model: "m" });
    await trace.take();
    await t.broker.sendMessage("c1", "next");
    expect(await trace.take()).toEqual(["runtime send next", "status running"]);
  });
});

describe("a limit that moved since the runtime started", () => {
  it("costs a quiet restart before the next message, which resumes the conversation", async () => {
    await traced();
    await limitTo(100);
    await idleChat({ model: "m" });
    await limitTo(200);
    await t.broker.sendMessage("c1", "next");
    await expect.poll(() => t.specs.length).toBe(2);
    expect(await trace.take()).toEqual(["runtime dispose", "status idle", "status running", "runtime send next"]);
    expect(t.specs[1]).toMatchObject({ resumeSessionId: "s1", contextTokenLimit: 200 });
    // Nothing moved this time.
    await t.finish("c1");
    await t.broker.sendMessage("c1", "again");
    expect(t.specs).toHaveLength(2);
  });

  it("is handed to a runtime that takes one live, with the window hint, once", async () => {
    await traced();
    await limitTo(100, { window: 500 });
    await idleChat({ model: "m" });
    const told: unknown[] = [];
    Object.assign(t.runtime(), { setContextTokenLimit: async (...args: unknown[]) => void told.push(args) });
    await limitTo(200, { window: 500 });
    await t.broker.sendMessage("c1", "two");
    await t.finish("c1");
    // The hint alone counts too, on a runtime that reads it.
    await limitTo(200, { window: 600 });
    await t.broker.sendMessage("c1", "three");
    await t.finish("c1");
    await t.broker.sendMessage("c1", "four");
    expect(told).toEqual([[200, 500], [200, 600]]);
    expect(live()).toMatchObject({ compactLimit: 200, compactWindowHint: 600 });
    expect(t.specs).toHaveLength(1);
  });

  it("falls back to the restart when the runtime refuses it", async () => {
    await traced();
    await limitTo(100);
    await idleChat({ model: "m" });
    Object.assign(t.runtime(), { setContextTokenLimit: async () => { throw new Error("would not notice"); } });
    await limitTo(200);
    await t.broker.sendMessage("c1", "next");
    await expect.poll(() => t.specs.length).toBe(2);
    expect(t.specs[1]!.contextTokenLimit).toBe(200);
  });

  it("does not restart under a turn that began while the runtime was being asked", async () => {
    await traced();
    await limitTo(100);
    await idleChat({ model: "m" });
    Object.assign(t.runtime(), {
      setContextTokenLimit: async () => {
        live().turnOpen = true;
        throw new Error("would not notice");
      },
    });
    await limitTo(200);
    await t.broker.sendMessage("c1", "next");
    expect(await trace.take()).not.toContain("runtime dispose");
    expect(live().compactLimit).toBe(100);
  });

  it("only moves the number for a runtime that never reads it", async () => {
    await traced({ nativeContextLimit: false });
    await limitTo(100);
    await idleChat({ model: "m" });
    await limitTo(200, { window: 600 });
    await t.broker.sendMessage("c1", "next");
    expect(await trace.take()).toEqual(["runtime send next", "status running"]);
    expect(live()).toMatchObject({ compactLimit: 200, compactWindowHint: 600 });
  });

  it("notes a window hint that a runtime cannot take live, and does nothing about it", async () => {
    await traced();
    await limitTo(100, { window: 500 });
    await idleChat({ model: "m" });
    await limitTo(100, { window: 600 });
    await t.broker.sendMessage("c1", "next");
    expect(await trace.take()).toEqual(["runtime send next", "status running"]);
    expect(live().compactWindowHint).toBe(600);
  });

  it("waits while a turn runs", async () => {
    await traced();
    await limitTo(100);
    await t.start({ model: "m" });
    await trace.take();
    await limitTo(200);
    await t.broker.sendMessage("c1", "steer");
    expect(await trace.take()).toEqual(["runtime send steer", "status running"]);
    expect(live().compactLimit).toBe(100);
  });
});

describe("a turn that ends past the limit", () => {
  const endAt = (contextTokens: number) => t.finish("c1", { type: "usage", contextTokens, contextWindow: 1_000 });

  it("compacts on the side with the standing focus, and the turn still ends", async () => {
    await traced();
    await limitTo(100, { instructions: "decisions" });
    await t.start({ model: "m" });
    await trace.take();
    await endAt(100);
    expect(await trace.take()).toEqual(['runtime compact "decisions"', "status idle", "attention idle"]);
  });

  it("says so when that is refused, still ends the turn, and tries again once the reading has moved", async () => {
    await traced();
    await limitTo(100);
    await t.start({ model: "m" });
    const compact = vi.spyOn(t.runtime(), "compact").mockRejectedValue(new Error("too short"));
    await trace.take();
    await endAt(150);
    expect((await trace.take()).sort()).toEqual(["attention idle", "error: compact failed (too short)", "status idle"]);
    expect(await notices()).toEqual(["compact failed: too short"]);
    expect(warned()).toEqual([["compact failed", "c1", "too short"]]);
    // A turn that leaves the same reading has given it nothing new to compact.
    await t.broker.sendMessage("c1", "more");
    await endAt(150);
    expect(compact).toHaveBeenCalledTimes(1);
    await t.broker.sendMessage("c1", "more");
    await endAt(160);
    expect(compact).toHaveBeenCalledTimes(2);
  });

  it("chains the compaction onto the turn where it is one, and does not try the same reading twice", async () => {
    await traced(asTurns);
    await limitTo(100);
    await t.start({ model: "m" });
    // The runtime holds the command until it gets to it, which is what keeps the chat running.
    const pending = vi.spyOn(t.runtime(), "pending").mockReturnValue(1);
    await trace.take();
    t.runtime().emit({ type: "usage", contextTokens: 150, contextWindow: 1_000 }, { type: "turn-end", ok: true, subtype: "success" });
    await expect.poll(() => live().autoCompactedAt).toBe(150);
    expect(await trace.take()).toEqual(["runtime compact", "status running"]);
    pending.mockReturnValue(0);
    await endAt(150);
    expect(await trace.take()).toEqual(["status idle", "attention idle"]);
    await t.broker.sendMessage("c1", "more");
    await trace.take();
    await endAt(160);
    expect(await trace.take()).toEqual(["runtime compact", "status idle", "attention idle"]);
  });

  it("is left alone below the limit, without one, and after a turn that failed", async () => {
    await traced({ nativeContextLimit: false }); // Or each move of the limit would restart it.
    await limitTo(100);
    await t.start({ model: "m" });
    await endAt(99);
    await limitTo(undefined);
    await t.broker.sendMessage("c1", "two");
    await endAt(5_000);
    await limitTo(100);
    await t.broker.sendMessage("c1", "three");
    t.runtime().emit({ type: "usage", contextTokens: 6_000 }, { type: "turn-end", ok: false, subtype: "error" });
    await expect.poll(() => t.broker.getStatus("c1")).toBe("failed");
    expect((await trace.take()).filter((s) => s.startsWith("runtime compact"))).toEqual([]);
  });

  it("is left alone while the chat is paused", async () => {
    await traced();
    await limitTo(100);
    await t.start({ model: "m" });
    await t.broker.pauseChat("c1");
    await trace.take();
    t.runtime().emit({ type: "usage", contextTokens: 150 }, { type: "turn-end", ok: true, subtype: "success" });
    await expect.poll(() => live().turnOpen).toBe(false);
    expect((await trace.take()).filter((s) => s.startsWith("runtime"))).toEqual([]);
  });
});

describe("clearContext", () => {
  it("throws for a chat the broker does not have", async () => {
    await traced();
    expect(() => t.broker.clearContext("nope")).toThrow("No live session for chat nope");
  });

  it("ends the thread of a runtime that cannot clear in place, and the next message starts a fresh one", async () => {
    await traced();
    await idleChat();
    const { abortSignal } = t.specs[0]!;
    t.broker.clearContext("c1");
    expect(await trace.take()).toEqual([
      "runtime dispose", "save sessionId=- costBaselineUsd=- tokenBaseline=-", "status idle", "attention idle", "chat-update",
    ]);
    expect(abortSignal!.aborted).toBe(true);
    expect(live()).toMatchObject({ started: false, sessionId: undefined, harnessSession: undefined, managerGrant: undefined });
    // The quiet-restart flag stays down: nothing here would ever lower it, and the next real end would go unannounced.
    expect(live().switching).toBeFalsy();
    expect(await notices()).toEqual(["Cleared the model's context (transcript kept)."]);
    await t.broker.sendMessage("c1", "next");
    await expect.poll(() => t.specs.length).toBe(2);
    expect(t.specs[1]!.resumeSessionId).toBeUndefined();
  });

  it("settles the turn it cuts off", async () => {
    await traced();
    await t.start();
    await trace.take();
    t.broker.clearContext("c1");
    expect(await trace.take()).toEqual([
      "runtime dispose", "save sessionId=- costBaselineUsd=- tokenBaseline=-", "status idle", "attention idle", "chat-update",
    ]);
    expect(live().turnOpen).toBe(false);
  });

  it("is a turn of its own on a runtime that works that way, by its own call where it has one", async () => {
    await traced(asTurns);
    await idleChat();
    t.broker.clearContext("c1");
    expect(await trace.take()).toEqual(["runtime send /clear", "status running"]);
    await t.finish("c1");
    await trace.take();
    const clear = vi.fn(async () => {});
    Object.assign(t.runtime(), { clear });
    t.broker.clearContext("c1");
    expect(await trace.take()).toEqual(["status running"]);
    expect(clear).toHaveBeenCalledOnce();
  });

  it("starts a chat that has no process, to have it cleared", async () => {
    await traced(asTurns);
    await coldChat();
    t.broker.clearContext("c1");
    await expect.poll(() => t.specs.length).toBe(1);
    expect(await trace.take()).toEqual(["status running", "runtime send /clear"]);
  });
});
