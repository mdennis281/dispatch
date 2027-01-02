/** Who uses a plugin, and halting them around its update. The chats are real, on a scripted runtime; the plugin host is a stub. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { pluginIdle, type PluginInfo, type PluginUse, type TerminalInfo } from "@dispatch/shared";
import { scriptedBroker, type ScriptedBroker } from "./broker/scripted-harness.testkit.js";
import { PauseService } from "./pause.js";
import { PluginApply, type PluginApplyDeps } from "./plugin-apply.js";

// The default is a second, which these waits outlast on a machine that is busy.
vi.setConfig({ expect: { poll: { timeout: 10_000 } } });

let t: ScriptedBroker;
afterEach(() => t.dispose());

const plugin = (over: Partial<PluginInfo> = {}): PluginInfo =>
  ({ id: "mac", name: "Mac", status: "active", updateReady: { version: "2.0.0" }, ...over }) as PluginInfo;

interface Setup {
  providers?: string[];
  servers?: string[];
  shells?: Partial<TerminalInfo>[];
  callers?: string[];
  inUse?: PluginUse[] | null;
  reload?: () => Promise<PluginInfo>;
  goingDown?: boolean;
  /** There is an update to apply. */
  ready?: boolean;
  asked?: () => Promise<void>;
}

async function setup(over: Setup = {}) {
  t = await scriptedBroker();
  const { broker, store } = t;
  const pause = new PauseService({
    broker,
    file: store.pauseFile(),
    chatsWithProcesses: async () => [],
    killChat: async () => {},
    haltWaitMs: 1_000,
    send: (chatId, text, opts) => broker.sendMessage(chatId, text, opts),
  });
  const deps: PluginApplyDeps = {
    plugins: {
      get: (id) => (id === "mac" ? plugin(over.ready === false ? { updateReady: undefined } : {}) : undefined),
      restartsWith: () => [plugin()],
      providersOf: () => over.providers ?? [],
      inUse: async () => {
        await over.asked?.();
        return over.inUse === null ? undefined : (over.inUse ?? []);
      },
      mcpServers: () => (over.servers ?? []).map((name) => ({ name, pluginId: "mac" })),
      reload: over.reload ?? (async () => plugin({ updateReady: undefined })),
      goingDown: !!over.goingDown,
    },
    pause,
    sessions: () => broker.list(),
    terminals: () => (over.shells ?? []) as TerminalInfo[],
    backends: () => [{ id: "mac-shell", label: "Mac", shell: "bash", pluginId: "mac" }],
    toolCallers: () => new Set(over.callers),
    chats: () => store.listChats(),
  };
  return { apply: new PluginApply(deps), pause, deps };
}

const init = { type: "init", sessionId: "s1", model: "m" } as const;
const status = (id = "c1") => t.broker.getStatus(id);
const sent = () => t.runtime().sent.map((m) => m.text);
const shell = (over: Partial<TerminalInfo> = {}, state = "ready") =>
  ({ chatId: "c1", status: "live", location: { backend: "mac-shell", label: "Mac", state }, ...over }) as Partial<TerminalInfo>;

/** A chat in the middle of an answer, whose runtime ends the turn when it is interrupted. */
async function answering(chat: { id?: string } = {}): Promise<void> {
  await t.start(chat);
  const runtime = t.runtime();
  runtime.interrupt = async () => runtime.emit({ type: "turn-end", ok: false, subtype: "error" });
  runtime.emit(init);
  await expect.poll(async () => (await t.rows(chat.id ?? "c1")).some((r) => r.kind === "system")).toBe(true);
}

describe("who uses a plugin", () => {
  it("is every chat on its provider, its machines, its tools, and what it says itself", async () => {
    const { apply } = await setup({
      providers: ["codex"], callers: ["c1"], inUse: [{ what: "an upload", chatId: "c1" }, { what: "a backup" }],
      shells: [shell(), shell(), shell({ status: "exited" }), shell({ chatId: "c2" }, "fallback")],
    });
    await answering();
    const usage = await apply.usage("mac");
    expect(usage.chats).toHaveLength(1);
    expect(usage.chats[0]).toMatchObject({ id: "c1", working: true, loses: ["an upload", "2 open shells"] });
    expect([...usage.chats[0]!.uses].sort()).toEqual(["other", "provider", "terminal", "tool"]);
    expect(usage).toMatchObject({ other: ["a backup"], silent: [], restarts: [] });
    expect(pluginIdle(usage)).toBe(false);
  });

  it("does not take a plugin for idle that does not say", async () => {
    const { apply } = await setup({ inUse: null });
    const usage = await apply.usage("mac");
    expect(usage).toMatchObject({ chats: [], silent: ["Mac"] });
    expect(pluginIdle(usage)).toBe(false);
    expect(await apply.whenIdle("mac")).toBeUndefined();
  });

  it("is nobody once the only chat is at rest", async () => {
    const reload = vi.fn(async () => plugin({ updateReady: undefined }));
    const { apply } = await setup({ providers: ["codex"], reload });
    await answering();
    expect(await apply.whenIdle("mac")).toBeUndefined();
    await t.finish("c1");
    expect(await apply.whenIdle("mac")).toMatchObject({ halted: [] });
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("applying an update", () => {
  it("halts the chat at work, restarts the plugin, and lets the chat go on in a new runtime", async () => {
    let during: unknown;
    const { apply } = await setup({
      providers: ["codex"],
      reload: async () => {
        during = { status: status(), ended: t.specs[0]!.abortSignal!.aborted, runtimes: t.specs.length };
        // Said while it is halted: kept for afterwards.
        await t.broker.sendMessage("c1", "and another thing");
        return plugin({ updateReady: undefined });
      },
    });
    await answering();
    const result = await apply.apply("mac");
    expect(during).toEqual({ status: "queued", ended: true, runtimes: 1 });
    expect(result).toEqual({ plugin: plugin({ updateReady: undefined }), others: [], halted: ["c1"], notResumed: [] });
    await expect.poll(() => t.specs.length).toBe(2);
    expect(t.specs[1]!.resumeSessionId).toBe("s1");
    await expect.poll(() => sent().join("\n")).toContain("and another thing");
    expect(sent().join("\n")).toContain('to update the plugin "mac"');
    expect(sent().join("\n")).toContain("running again in its new version");
    expect(t.broker.chatPauseStates).toEqual({});
  });

  it("is never seen at rest or announced as ended on the way", async () => {
    const { apply } = await setup({ providers: ["codex"] });
    await answering();
    const seen: string[] = [];
    t.bus.on("chat-status", (e) => void seen.push(e.status));
    await apply.apply("mac");
    await expect.poll(() => t.specs.length).toBe(2);
    // Before it is parked its turn ends, as with any pause.
    const parked = seen.slice(seen.indexOf("queued"));
    expect(parked).not.toContain("idle");
    expect(parked).not.toContain("done");
    expect(t.events.filter((e) => e.type === "attention-add")).toEqual([]);
  });

  it("holds what a chat at rest is sent meanwhile, and gives it a new runtime", async () => {
    const { apply } = await setup({
      providers: ["codex"],
      reload: async () => {
        expect(t.specs[0]!.abortSignal!.aborted).toBe(true);
        await t.broker.sendMessage("c1", "while you were out");
        expect(status()).toBe("queued");
        return plugin({ updateReady: undefined });
      },
    });
    await answering();
    await t.finish("c1");
    const attention = t.events.filter((e) => e.type === "attention-add").length;
    expect(await apply.whenIdle("mac")).toMatchObject({ halted: [], notResumed: [] });
    await expect.poll(() => t.specs.length).toBe(2);
    // Nothing of its own was cut short, so there is nothing to tell it.
    await expect.poll(sent).toEqual(["while you were out"]);
    expect(t.events.filter((e) => e.type === "attention-add")).toHaveLength(attention);
    expect(t.broker.chatPauseStates).toEqual({});
  });

  it("answers what a chat at rest is sent while its runtime is being ended", async () => {
    const { apply } = await setup({ providers: ["codex"] });
    await answering();
    await t.finish("c1");
    const runtime = t.runtime();
    const dispose = runtime.dispose.bind(runtime);
    runtime.dispose = async () => {
      await t.broker.sendMessage("c1", "one more thing");
      await dispose();
    };
    await apply.apply("mac");
    await expect.poll(() => t.specs.length).toBe(2);
    await expect.poll(sent).toEqual(["one more thing"]);
  });

  it("leaves a chat at rest as it was when nothing is sent", async () => {
    const { apply } = await setup({ providers: ["codex"] });
    await answering();
    await t.finish("c1");
    await apply.apply("mac");
    expect(status()).toBe("idle");
    expect(t.specs).toHaveLength(1);
  });

  it("gives a chat at rest with its MCP server a new runtime", async () => {
    const { apply, deps } = await setup({ servers: ["mac-mcp"] });
    await answering();
    await t.finish("c1");
    const { sessions } = deps;
    deps.sessions = () => sessions().map((s) => ({ ...s, mcpServers: ["mac-mcp"] }));
    await apply.whenIdle("mac");
    expect(t.specs[0]!.abortSignal!.aborted).toBe(true);
  });

  it("counts a command left running between turns as something to lose, and says when it is gone", async () => {
    const reload = vi.fn(async () => plugin({ updateReady: undefined }));
    const { apply } = await setup({ providers: ["codex"], reload });
    await answering();
    await t.finish("c1");
    Object.assign(t.runtime(), { backgroundTasks: () => ["pnpm build"] });
    expect((await apply.usage("mac")).chats).toMatchObject([{ id: "c1", working: false, loses: ["pnpm build"] }]);
    expect(await apply.whenIdle("mac")).toBeUndefined();
    expect(reload).not.toHaveBeenCalled();
    expect(t.specs[0]!.abortSignal!.aborted).toBe(false);
    expect(await apply.apply("mac")).toMatchObject({ halted: ["c1"], notResumed: [] });
    await expect.poll(() => t.specs.length).toBe(2);
    await expect.poll(() => sent().join("\n")).toContain("will not report back");
  });

  it("keeps what a plugin does for a chat that is gone", async () => {
    const { apply } = await setup({ inUse: [{ what: "an upload", chatId: "deleted" }] });
    const usage = await apply.usage("mac");
    expect(usage).toMatchObject({ chats: [], other: ["an upload"] });
    expect(pluginIdle(usage)).toBe(false);
  });

  it("halts nobody when there is no update to apply", async () => {
    const reload = vi.fn(async () => plugin());
    const { apply } = await setup({ providers: ["codex"], ready: false, reload });
    await answering();
    await expect(apply.apply("mac")).rejects.toThrow("no update waiting");
    await expect(apply.apply("nobody")).rejects.toThrow('no plugin "nobody"');
    expect(status()).toBe("running");
    expect(reload).not.toHaveBeenCalled();
  });

  it("by itself gives way to a chat that began while the plugin was being asked", async () => {
    const reload = vi.fn(async () => plugin());
    let asked = async () => {};
    const { apply } = await setup({ providers: ["codex"], reload, asked: () => asked() });
    asked = () => answering();
    expect(await apply.whenIdle("mac")).toBeUndefined();
    expect(reload).not.toHaveBeenCalled();
    expect(status()).toBe("running");
  });

  it("leaves chats alone that do not use it", async () => {
    const { apply } = await setup();
    await answering();
    expect(await apply.apply("mac")).toMatchObject({ halted: [] });
    expect(status()).toBe("running");
    expect(t.specs).toHaveLength(1);
  });

  it("lets them go on when it fails, and says so", async () => {
    const { apply } = await setup({ providers: ["codex"], reload: async () => plugin({ updateReady: undefined, updateError: "boom" }) });
    await answering();
    expect(await apply.apply("mac")).toMatchObject({ error: "boom", halted: ["c1"], notResumed: [] });
    await expect.poll(() => t.specs.length).toBe(2);
    await expect.poll(() => sent().join("\n")).toContain("The update did not go through");
  });

  it("lets them go on when it is refused", async () => {
    const { apply } = await setup({ providers: ["codex"], reload: async () => { throw new Error("still starting"); } });
    await answering();
    await expect(apply.apply("mac")).rejects.toThrow("still starting");
    await expect.poll(() => t.specs.length).toBe(2);
  });

  it("ends the runtime of a chat that does not stop, and continues it all the same", async () => {
    const { apply } = await setup({ providers: ["codex"] });
    await answering();
    t.runtime().interrupt = async () => {};
    expect(await apply.apply("mac")).toMatchObject({ halted: ["c1"], notResumed: [] });
    await expect.poll(() => t.specs.length).toBe(2);
  }, 20_000);

  it("leaves a chat paused that somebody pauses meanwhile", async () => {
    const { apply, pause } = await setup({
      providers: ["codex"],
      reload: async () => {
        // Resume does nothing while the plugin is away; Pause makes the halt theirs.
        expect(await pause.resumeChat("c1")).toEqual({ notified: [] });
        await pause.pauseChat("c1");
        return plugin({ updateReady: undefined });
      },
    });
    await answering();
    expect(await apply.apply("mac")).toMatchObject({ halted: ["c1"], notResumed: [] });
    expect(status()).toBe("queued");
    expect(t.specs).toHaveLength(1);
    expect(await pause.resumeChat("c1")).toEqual({ notified: ["c1"] });
    await expect.poll(() => t.specs.length).toBe(2);
  });

  it("cut short by the end of the server, lets them go on at the next start", async () => {
    const { apply, pause } = await setup({ providers: ["codex"], goingDown: true });
    await answering();
    await apply.apply("mac");
    expect(status()).toBe("queued");
    const { readFile } = await import("node:fs/promises");
    const saved = JSON.parse(await readFile(t.store.pauseFile(), "utf8")) as { chats: Record<string, unknown> };
    expect(saved.chats.c1).toMatchObject({ update: { plugin: "mac" }, interrupted: ["c1"] });
    await pause.resumeLeftHalted();
    await expect.poll(() => t.specs.length).toBe(2);
    expect(t.broker.chatPauseStates).toEqual({});
  });
});
