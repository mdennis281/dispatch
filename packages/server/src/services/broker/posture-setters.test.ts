/**
 * Changing a chat's mode, model, effort, agent, persona, provider and account. Driven through the broker, with every
 * step in order: a person sees the notices, and a restart nobody asked for must stay quiet.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_PROVIDER } from "@dispatch/plugin-claude/descriptor";
import type { ModeConfig } from "@dispatch/shared";
import type { HarnessRegistry } from "../../harness/index.js";
import type { Harness } from "../../harness/types.js";
import { captureLogs, type LogCapture } from "../../log.js";
import type { AppSettings } from "../../store/index.js";
import { AuthoredConfigService } from "../authored-config.js";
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
  vi.restoreAllMocks();
  logs.restore();
  await t.dispose();
});

const init = { type: "init", sessionId: "s1", model: "m" } as const;
const mode = (id: string, permissionMode: ModeConfig["permissionMode"], over: Partial<ModeConfig> = {}): ModeConfig =>
  ({ id, name: id, permissionMode, scope: "global", ...over }) as ModeConfig;
const inside = () => t.broker as unknown as { sessions: Map<string, LiveSession>; harnesses: HarnessRegistry };
const live = (id = "c1") => inside().sessions.get(id)!;
const record = async (id = "c1") => (await t.store.getChat(id))!;
const settings = (change: Record<string, unknown>) => t.store.updateSettings((s) => ({ ...s, ...change }) as AppSettings);
const warned = () => logs.records.filter((r) => r.level === "warn" || r.level === "error").map((r) => r.msg);

/** A broker, traced from its first message on. */
async function traced(over: Parameters<typeof scriptedBroker>[0] = {}): Promise<void> {
  t = await scriptedBroker(over);
  trace = traceOf(t);
}

/** A chat whose first turn is over and whose runtime is still there. */
async function idleChat(chat: Parameters<ScriptedBroker["start"]>[0] = {}): Promise<void> {
  await t.start(chat);
  await t.finish("c1", init);
  await trace.take();
}

/** A promise a test lets go of. */
function hold(): { wait: Promise<void>; release: () => void } {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { wait, release };
}

/** The next message starts a new process, which picks the conversation up where it was. */
async function resumesOnNextMessage(): Promise<void> {
  const before = t.specs.length;
  await t.broker.sendMessage("c1", "next");
  await expect.poll(() => t.specs.length).toBe(before + 1);
  expect(t.specs.at(-1)!.resumeSessionId).toBe("s1");
}

describe("a chat the broker does not have", () => {
  it("is refused by every setter, in the words each one uses", async () => {
    await traced();
    const { broker } = t;
    for (const set of [
      broker.setMode("nope", "plan"), broker.setEffort("nope", "low"), broker.setPersona("nope", null),
      broker.setAgent("nope", null), broker.setModel("nope", "m"),
    ]) await expect(set).rejects.toThrow("No live session for chat nope");
    await expect(broker.setHarness("nope", "codex")).rejects.toThrow('chat "nope" not found');
    await expect(broker.setSubscription("nope", "one")).rejects.toThrow('chat "nope" not found');
    expect(await trace.take()).toEqual([]);
  });
});

describe("setMode", () => {
  it("before the first turn only changes the record and the answer", async () => {
    await traced();
    t.broker.create(await t.store.saveChat({
      id: "c1", projectId: "p1", title: "T", harness: "codex", worktrees: [], prs: [], createdAt: 1,
    } as never));
    await trace.take();
    expect(await t.broker.setMode("c1", "plan")).toBe("plan");
    expect(t.broker.getSession("c1")!.modeId).toBe("plan");
    expect(await trace.take()).toEqual(['save modeId="plan"', "chat-update"]);
  });

  it("tells a live runtime, and does not restart it when the tools stay the same", async () => {
    await traced();
    await idleChat();
    expect(await t.broker.setMode("c1", "plan")).toBe("plan");
    expect(await trace.take()).toEqual([
      'runtime setPermissionMode "plan" {}', 'save modeId="plan"', "chat-update",
    ]);
    expect(t.broker.getSession("c1")!.started).toBe(true);
  });

  it("restarts an idle runtime quietly when the tools change, and the next message resumes the conversation", async () => {
    await traced();
    await t.store.saveMode(mode("strict", "plan", { disallowedTools: ["Bash"] }));
    await idleChat();
    expect(await t.broker.setMode("c1", "strict")).toBe("plan");
    // No "Session ended", and nobody is told anything.
    expect(await trace.take()).toEqual([
      "runtime dispose", "status idle", 'save modeId="strict"', "chat-update",
    ]);
    expect(t.broker.getSession("c1")).toMatchObject({ started: false, status: "idle" });
    expect(live().switching).toBe(false);
    await resumesOnNextMessage();
  });

  it("waits for the turn to end before it restarts, and refuses the tool meanwhile", async () => {
    await traced();
    await t.store.saveMode(mode("strict", "plan", { name: "Strict", disallowedTools: ["Bash"] }));
    await t.start();
    t.runtime().emit(init);
    await trace.take();
    await t.broker.setMode("c1", "strict");
    expect(await trace.take()).toEqual([
      'runtime setPermissionMode "plan" {"disallowedTools":["Bash"]}', 'save modeId="strict"', "chat-update",
    ]);
    expect(await t.specs[0]!.toolGuard!("Bash", { command: "ls" }, {})).toMatch(/not available in Strict mode/);
    await t.finish("c1");
    expect(await trace.take()).toEqual(["status idle", "attention idle", "runtime dispose", "status idle"]);
    expect(live()).toMatchObject({ pendingPolicyRestart: false, switching: false, started: false });
    await resumesOnNextMessage();
  });

  it("restarts after a turn that failed too", async () => {
    await traced();
    await t.store.saveMode(mode("strict", "default", { disallowedTools: ["Bash"] }));
    await t.start();
    t.runtime().emit(init);
    await t.broker.setMode("c1", "strict");
    await trace.take();
    t.runtime().emit({ type: "turn-end", ok: false, subtype: "error" });
    await expect.poll(() => live().started).toBe(false);
    expect(await trace.take()).toEqual(["status failed", "runtime dispose", "status idle"]);
  });

  it("does not restart under a message that was waiting for the turn: the turn after it pays", async () => {
    await traced();
    await t.store.saveMode(mode("strict", "default", { disallowedTools: ["Bash"] }));
    await t.start();
    t.runtime().emit(init);
    await t.broker.setMode("c1", "strict");
    // The debt is settled in the same tick as the flush, so the held message has to have opened its turn by then.
    live().pendingSends.push({ text: "held", opts: {} });
    const drain = vi.spyOn(t.broker, "sendMessage").mockImplementationOnce(async () => { live().turnOpen = true; });
    await trace.take();
    t.runtime().emit({ type: "turn-end", ok: true, subtype: "success" });
    await expect.poll(() => drain.mock.calls.length).toBe(1);
    expect(await trace.take()).toEqual(["status idle", "attention idle"]);
    expect(live()).toMatchObject({ pendingPolicyRestart: true, started: true });
    live().turnOpen = false;
    await t.finish("c1");
    expect(await trace.take()).toEqual(["status idle", "attention idle", "runtime dispose", "status idle"]);
  });

  it("logs a restart that could not stop the runtime, and leaves the next real end its announcement", async () => {
    await traced();
    await t.store.saveMode(mode("strict", "default", { disallowedTools: ["Bash"] }));
    await t.start();
    t.runtime().emit(init);
    await t.broker.setMode("c1", "strict");
    vi.spyOn(t.broker, "stop").mockRejectedValueOnce(new Error("stuck"));
    await t.finish("c1");
    await trace.take();
    expect(logs.records.filter((r) => r.scope === "broker" && r.level === "warn")).toMatchObject([
      { msg: "policy restart stop failed", chatId: "c1" },
    ]);
    expect(live()).toMatchObject({ pendingPolicyRestart: false, switching: false });
    await t.broker.stop("c1");
    expect(await trace.take()).toEqual(["runtime dispose", "status done", "attention done"]);
  });

  it("reports a runtime that refuses the mode, and still changes it", async () => {
    await traced();
    await idleChat();
    const refuse = vi.spyOn(t.runtime(), "setPermissionMode");
    refuse.mockRejectedValueOnce(new Error("no such posture"));
    expect(await t.broker.setMode("c1", "plan")).toBe("plan");
    refuse.mockRejectedValueOnce("just words");
    expect(await t.broker.setMode("c1", "acceptEdits")).toBe("acceptEdits");
    expect((await trace.take()).filter((s) => s !== "chat-update")).toEqual([
      "error: setMode failed (no such posture)", 'save modeId="plan"',
      "error: setMode failed (just words)", 'save modeId="acceptEdits"',
    ]);
  });

  it("cleared, follows the project's default again and leaves the record unpinned", async () => {
    await traced({
      projectConfig: {
        getAgent: () => null, getMode: () => null, getMcpServers: () => ({}), getSkills: () => [],
        buildInstructionsInjection: () => null, getDefaults: () => ({ mode: "acceptEdits" }),
      } as never,
    });
    await idleChat({ modeId: "plan" });
    expect(await t.broker.setMode("c1", null)).toBe("acceptEdits");
    expect(await trace.take()).toEqual([
      'runtime setPermissionMode "acceptEdits" {}', "save modeId=-", "chat-update",
    ]);
    expect(live().pins).not.toHaveProperty("modeId");
    expect((await record()).modeId).toBeUndefined();
  });

  it("that cannot be read changes nothing", async () => {
    await traced();
    await idleChat();
    vi.spyOn(t.store, "getMode").mockRejectedValue(new Error("damaged"));
    await expect(t.broker.setMode("c1", "strict")).rejects.toThrow(/could not be read/);
    expect(await trace.take()).toEqual([]);
    expect(live()).toMatchObject({ modeId: "auto", pins: { modeId: "auto" } });
  });

  it("says so when the record cannot be written", async () => {
    await traced();
    await idleChat();
    vi.spyOn(t.store, "patchChat").mockRejectedValueOnce(new Error("disk full"));
    await t.broker.setMode("c1", "plan");
    expect(await trace.take()).toEqual(['runtime setPermissionMode "plan" {}', "error: failed to update chat (disk full)"]);
  });
});

describe("setEffort", () => {
  it("pushes the level to the runtime and pins it", async () => {
    await traced();
    await idleChat();
    await t.broker.setEffort("c1", "high");
    expect(await trace.take()).toEqual(['runtime setEffort "high"', 'save effort="high"', "chat-update"]);
    expect(live()).toMatchObject({ effort: "high", pins: { effort: "high" } });
  });

  it("cleared, takes the app's default for this provider", async () => {
    await traced();
    await settings({ harness: { defaults: { codex: { effort: "low" } } } });
    await idleChat();
    await t.broker.setEffort("c1", null);
    expect(await trace.take()).toEqual(['runtime setEffort "low"', "save effort=-", "chat-update"]);
    expect(live().pins).not.toHaveProperty("effort");
  });

  it("does not wait for the runtime, and reports a refusal", async () => {
    await traced();
    await idleChat();
    vi.spyOn(t.runtime(), "setEffort").mockRejectedValueOnce(new Error("too high")).mockRejectedValueOnce("just words");
    await t.broker.setEffort("c1", "high");
    await t.broker.setEffort("c1", "low");
    expect((await trace.take()).filter((s) => s.startsWith("error"))).toEqual([
      "error: setEffort failed (too high)", "error: setEffort failed (just words)",
    ]);
    expect(live().effort).toBe("low");
  });

  it("is also what a message with its own level goes through, without pinning it", async () => {
    await traced();
    await idleChat();
    await t.broker.sendMessage("c1", "harder", { effort: "high" });
    expect((await trace.take()).slice(0, 2)).toEqual(['runtime setEffort "high"', "runtime send harder"]);
    expect(live()).toMatchObject({ effort: "high", pins: { effort: "medium" } });
    expect((await record()).effort).toBe("medium");
  });
});

describe("setPersona", () => {
  const withPersonas = async (): Promise<AuthoredConfigService> => {
    // Only the shipped personas: the folder a person would add their own to does not exist.
    const authored = new AuthoredConfigService({ globalRoot: join(process.cwd(), "no-such-folder") });
    await traced({ authored });
    return authored;
  };

  it("restarts an idle runtime quietly, then saves", async () => {
    await withPersonas();
    await idleChat();
    await t.broker.setPersona("c1", "product-owner");
    expect(await trace.take()).toEqual([
      "runtime dispose", "status idle", 'save personaId="product-owner"', "chat-update",
    ]);
    expect(live()).toMatchObject({ personaId: "product-owner", personaChange: undefined, started: false });
    await resumesOnNextMessage();
    await t.finish("c1");
    await trace.take();
    await t.broker.setPersona("c1", null);
    expect(await trace.take()).toEqual(["runtime dispose", "status idle", "save personaId=-", "chat-update"]);
  });

  it("finds the project's own personas", async () => {
    await withPersonas();
    const personas = join(t.store.projectConfigDir("p1"), "personas");
    await mkdir(personas, { recursive: true });
    await writeFile(join(personas, "sceptic.md"), "# Sceptic\n\nDoubt it.");
    await idleChat();
    await t.broker.setPersona("c1", "sceptic");
    expect((await record()).personaId).toBe("sceptic");
  });

  it("refuses an unknown one, and a second try is not blocked by the first", async () => {
    await withPersonas();
    await idleChat();
    await expect(t.broker.setPersona("c1", "nobody")).rejects.toThrow('Persona "nobody" is unavailable.');
    expect(await trace.take()).toEqual([]);
    await t.broker.setPersona("c1", "product-owner");
    expect((await record()).personaId).toBe("product-owner");
  });

  it("refuses while a turn runs, and while another change is under way", async () => {
    const authored = await withPersonas();
    await t.start();
    await expect(t.broker.setPersona("c1", "product-owner")).rejects.toThrow("Wait for the current turn to finish before changing persona.");
    await t.finish("c1", init);
    const reading = hold();
    const list = authored.list.bind(authored);
    vi.spyOn(authored, "list").mockImplementationOnce(async (kind) => (await reading.wait, list(kind)));
    const first = t.broker.setPersona("c1", "product-owner");
    await expect(t.broker.setPersona("c1", null)).rejects.toThrow("A persona change is already in progress.");
    reading.release();
    await first;
    expect((await record()).personaId).toBe("product-owner");
  });

  it("refuses when a turn began while the definition was being read", async () => {
    const authored = await withPersonas();
    await idleChat();
    const list = authored.list.bind(authored);
    vi.spyOn(authored, "list").mockImplementationOnce(async (kind) => {
      live().turnOpen = true;
      return list(kind);
    });
    await expect(t.broker.setPersona("c1", "product-owner")).rejects.toThrow("Wait for the current turn");
    live().turnOpen = false;
    expect(await trace.take()).toEqual([]);
    expect(live().started).toBe(true);
  });

  it("needs somewhere to read personas from, except to take one off", async () => {
    await traced();
    await idleChat();
    await expect(t.broker.setPersona("c1", "product-owner")).rejects.toThrow("Persona configuration is unavailable.");
    await t.broker.setPersona("c1", null);
    expect(await trace.take()).toEqual(["runtime dispose", "status idle", "save personaId=-", "chat-update"]);
  });

  it("says so when the chat has been deleted meanwhile", async () => {
    await withPersonas();
    await idleChat();
    await t.store.deleteChat("c1");
    await expect(t.broker.setPersona("c1", null)).rejects.toThrow("Chat no longer exists.");
    expect(live()).toMatchObject({ personaId: undefined, personaChange: undefined });
  });
});

describe("setAgent", () => {
  it("applies from the next start and touches nothing that runs", async () => {
    await traced();
    await idleChat();
    await t.broker.setAgent("c1", "builder");
    expect(live().agentId).toBe("builder");
    await t.broker.setAgent("c1", null);
    expect(live().agentId).toBeUndefined();
    expect(await trace.take()).toEqual(['save agentId="builder"', "save agentId=-", "chat-update", "chat-update"]);
    expect(live().started).toBe(true);
  });
});

describe("setModel", () => {
  it("switches a live runtime in place and pins the name, trimmed", async () => {
    await traced();
    await idleChat();
    await t.broker.setModel("c1", "  big  ");
    expect(await trace.take()).toEqual(['runtime setModel "big"', 'save model="big"', "chat-update"]);
    expect(live()).toMatchObject({ model: "big", modelOverride: "big", pins: { model: "big" }, started: true });
  });

  it.each([null, "", "   "])("cleared with %j, tells the runtime the default", async (nothing) => {
    await traced();
    await settings({ harness: { defaults: { codex: { model: "standard" } } } });
    await idleChat({ model: "big" });
    await t.broker.setModel("c1", nothing);
    expect(await trace.take()).toEqual(['runtime setModel "standard"', "save model=-", "chat-update"]);
    expect(live().pins).not.toHaveProperty("model");
  });

  it("cleared with no default anywhere, leaves the runtime alone", async () => {
    await traced({ capabilities: { liveModelSwitch: false } });
    await idleChat({ model: "big" });
    await t.broker.setModel("c1", null);
    expect(await trace.take()).toEqual(["save model=-", "chat-update"]);
    expect(live()).toMatchObject({ model: undefined, modelOverride: undefined, started: true });
  });

  it("reports a runtime that refuses, and pins the model all the same", async () => {
    await traced();
    await idleChat();
    vi.spyOn(t.runtime(), "setModel").mockRejectedValueOnce(new Error("no such model"));
    await t.broker.setModel("c1", "big");
    expect(await trace.take()).toEqual(["error: setModel failed (no such model)", 'save model="big"', "chat-update"]);
  });

  it("restarts a runtime that cannot switch in place, and tells the person why", async () => {
    await traced({ capabilities: { liveModelSwitch: false } });
    await idleChat();
    await t.broker.setModel("c1", "big");
    expect(await trace.take()).toEqual([
      'runtime setModel "big"', "runtime dispose",
      "save sessionId=- costBaselineUsd=- tokenBaseline=-",
      "status idle", "attention idle", 'save model="big"', "chat-update", "chat-update",
    ]);
    expect((await t.rows("c1")).filter((r) => r.kind === "notice")).toMatchObject([
      { level: "info", text: "Restarted the agent (switching to big) — this provider cannot change it on a live session." },
    ]);
    expect(live()).toMatchObject({ started: false, sessionId: undefined });
  });

  it("without a runtime has nothing to restart", async () => {
    await traced({ capabilities: { liveModelSwitch: false } });
    await idleChat();
    await t.broker.stop("c1");
    await trace.take();
    await t.broker.setModel("c1", "big");
    expect(await trace.take()).toEqual(['save model="big"', "chat-update"]);
  });
});

/** Register a second provider next to the scripted one. */
function addClaude(capabilities: Partial<Harness["capabilities"]> = {}): void {
  const { harnesses } = inside();
  const codex = harnesses.find("codex")!;
  harnesses.register({ ...codex, kind: "claude", capabilities: { ...codex.capabilities, ...capabilities } }, CLAUDE_PROVIDER);
}

describe("setHarness", () => {
  it("refuses a provider nothing registered, once the plugins have had their chance to", async () => {
    await traced();
    await idleChat();
    await expect(t.broker.setHarness("c1", "gemini")).rejects.toMatchObject({ code: "provider-unavailable" });
    const waited: string[] = [];
    Object.assign(t.broker, { plugins: { activationSettled: async () => void waited.push("asked"), modes: () => [], mcpServers: () => [] } });
    await expect(t.broker.setHarness("c1", "gemini")).rejects.toMatchObject({ code: "provider-unavailable" });
    expect(waited).toEqual(["asked"]);
    expect(await trace.take()).toEqual([]);
    // One that turns up while it waits is accepted, and one already there is not waited for.
    Object.assign(t.broker, { plugins: { activationSettled: async () => (waited.push("came"), addClaude()), modes: () => [], mcpServers: () => [] } });
    await t.broker.setHarness("c1", "claude");
    await t.broker.setHarness("c1", "codex");
    expect(waited).toEqual(["asked", "came"]);
  });

  it("stops the old runtime quietly, saves the handoff, then tells the person", async () => {
    await traced();
    await t.store.saveAgent({ id: "builder", name: "builder", instructions: "x", permissionMode: "default", scope: "global" } as never);
    await idleChat({ model: "big", effort: "high", agentId: "builder" });
    addClaude({ subagents: true });
    const before = live();
    await t.broker.setHarness("c1", "claude");
    expect(await trace.take()).toEqual([
      "runtime dispose", "status idle", "save the whole chat", "chat-update",
      "notice: Switched from codex to claude. The next turn will receive a transcript handoff.",
    ]);
    expect(live()).not.toBe(before);
    const chat = await record();
    expect(chat).toMatchObject({
      harness: "claude", effort: "high", agentId: "builder", status: "idle", harnessHandoff: { from: "codex", to: "claude" },
    });
    expect([chat.sessionId, chat.model, chat.subscriptionId]).toEqual([undefined, undefined, undefined]);
    expect(live()).toMatchObject({ harnessKind: "claude", sessionId: undefined, started: false });
  });

  it("drops an effort and an agent the new provider does not have", async () => {
    await traced();
    await t.store.saveAgent({ id: "builder", name: "builder", instructions: "x", permissionMode: "default", scope: "global" } as never);
    await idleChat({ effort: "high", agentId: "builder" });
    addClaude({ subagents: false, efforts: ["low"] });
    await t.broker.setHarness("c1", "claude");
    const chat = await record();
    expect([chat.effort, chat.agentId]).toEqual([undefined, undefined]);
  });

  it("does nothing for the provider the chat is on, unless an account is named", async () => {
    await traced();
    await settings({ subscriptions: [{ id: "one", name: "One", provider: "codex" }, { id: "two", name: "Two", provider: "codex", configDir: t.worktree }] });
    await idleChat({ subscriptionId: "one" });
    await t.broker.setHarness("c1", "codex");
    expect(await trace.take()).toEqual([]);
    await t.broker.setHarness("c1", "codex", "two");
    expect((await record()).subscriptionId).toBe("two");
  });

  it("hands nothing over from a chat that never named a provider", async () => {
    await traced();
    await t.store.saveChat({ id: "c1", projectId: "p1", title: "T", worktrees: [], prs: [], createdAt: 1 } as never);
    vi.spyOn(t.store, "getChat").mockResolvedValueOnce({ ...(await record()), harness: undefined } as never);
    await trace.take();
    await t.broker.setHarness("c1", "codex");
    expect(await trace.take()).toEqual(["save the whole chat", "chat-update", "notice: Switched to codex."]);
    expect((await record()).harnessHandoff).toBeUndefined();
  });
});

describe("setSubscription", () => {
  const accounts = () => settings({
    subscriptions: [
      { id: "one", name: "One", provider: "codex" },
      { id: "two", name: "Two", provider: "codex", configDir: t.worktree },
      { id: "other", name: "Other", provider: "claude" },
    ],
  });
  const carries = (transferSession: Harness["transferSession"]) => Object.assign(inside().harnesses.find("codex")!, { transferSession });

  it("refuses an account that does not exist", async () => {
    await traced();
    await idleChat();
    await expect(t.broker.setSubscription("c1", "gone")).rejects.toThrow('subscription "gone" not found');
    expect(await trace.take()).toEqual([]);
  });

  it("stops the runtime quietly, has the session copied, and resumes it on the new account", async () => {
    await traced();
    await accounts();
    await idleChat({ subscriptionId: "one" });
    const asked: unknown[] = [];
    carries(async (id, from, to) => {
      asked.push(id, from.subscriptionId, to.subscriptionId, live());
      return true;
    });
    await t.broker.setSubscription("c1", "two");
    expect(asked).toEqual(["s1", "one", "two", undefined]);
    expect(await trace.take()).toEqual([
      "runtime dispose", "status idle", "save the whole chat", "chat-update",
      "notice: Switched to Two. The conversation continues on that account with its full context.",
    ]);
    expect(await record()).toMatchObject({ subscriptionId: "two", sessionId: "s1", status: "idle" });
    await resumesOnNextMessage();
  });

  it.each<[string, Harness["transferSession"], string[]]>([
    ["the provider cannot copy one", undefined, []],
    ["the copy is refused", async () => false, []],
    ["the copy breaks", async () => { throw new Error("denied"); }, ["session not carried to the other account"]],
  ])("falls back to a transcript handoff when %s", async (_why, transferSession, logged) => {
    await traced();
    await accounts();
    await idleChat({ subscriptionId: "one" });
    carries(transferSession);
    await t.broker.setSubscription("c1", "two");
    expect(await trace.take()).toEqual([
      "runtime dispose", "status idle", "save the whole chat", "chat-update",
      "notice: Switched to Two. The session couldn't be carried across, so the next turn receives a transcript handoff.",
    ]);
    const chat = await record();
    expect(chat.sessionId).toBeUndefined();
    expect(chat).toMatchObject({
      subscriptionId: "two", harnessHandoff: { from: "codex", to: "codex", fromSubscription: "one", toSubscription: "two" },
    });
    expect(warned()).toEqual(logged);
  });

  it("hands nothing over when the chat has no conversation yet", async () => {
    await traced();
    await accounts();
    t.broker.create(await t.store.saveChat({
      id: "c1", projectId: "p1", title: "T", harness: "codex", subscriptionId: "one", worktrees: [], prs: [], createdAt: 1,
    } as never));
    await trace.take();
    await t.broker.setSubscription("c1", "two");
    expect(await trace.take()).toEqual(["save the whole chat", "chat-update", "notice: Switched to Two."]);
    expect((await record()).harnessHandoff).toBeUndefined();
  });

  it("pins the account a chat was already using, and is silent when it was pinned", async () => {
    await traced();
    await accounts();
    await idleChat();
    await t.broker.setSubscription("c1", "one");
    expect(await trace.take()).toEqual(["save the whole chat", "chat-update"]);
    expect([(await record()).subscriptionId, live().subscriptionId, live().started]).toEqual(["one", "one", true]);
    await t.broker.setSubscription("c1", "one");
    expect(await trace.take()).toEqual([]);
  });

  it("of another provider is a move to that provider", async () => {
    await traced();
    await accounts();
    await idleChat({ subscriptionId: "one" });
    addClaude();
    await t.broker.setSubscription("c1", "other");
    expect(await trace.take()).toEqual([
      "runtime dispose", "status idle", "save the whole chat", "chat-update",
      "notice: Switched from codex to claude. The next turn will receive a transcript handoff.",
    ]);
    expect(await record()).toMatchObject({ harness: "claude", subscriptionId: "other" });
  });

  it("carries out a \"Clear context\" that was still waiting instead of copying the old conversation", async () => {
    await traced({ capabilities: { controlTurns: true } });
    await accounts();
    await idleChat({ subscriptionId: "one" });
    live().outbox.push({ id: "x", text: "/clear", control: true, command: { kind: "clear" }, priority: "next" });
    const copy = vi.fn(async () => true);
    carries(copy);
    await t.broker.setSubscription("c1", "two");
    expect(copy).not.toHaveBeenCalled();
    expect((await trace.take()).at(-1)).toBe("notice: Switched to Two.");
    expect((await record()).sessionId).toBeUndefined();
  });
});

describe("setTerminalLocation", () => {
  const MAC = "remote-host/mac";
  /** A project whose chats run here unless pinned, and one machine. */
  const machines = () => ({
    size: 1, chatIdle: () => undefined, agentNote: async () => undefined, ports: () => [],
    defaultBackendOf: (c: { terminalBackend?: string }) => c.terminalBackend ?? "local",
    labelOf: (id: string) => (id === MAC ? "Mac" : "this computer"),
  }) as never;
  const notices = async () => (await t.rows("c1")).filter((r) => r.kind === "notice").map((r) => (r as { text: string }).text);

  it("restarts an idle runtime, leaves a notice, and tells the agent once with its next message", async () => {
    await traced({ terminalBackends: machines() });
    await idleChat();
    const by = { kind: "chat", chatId: "c9", title: "Boss" } as const;
    expect(await t.broker.setTerminalLocation("c1", MAC, by)).toEqual({ id: MAC, label: "Mac", changed: true, restart: "done" });
    expect((await record()).terminalBackend).toBe(MAC);
    expect(live()).toMatchObject({ started: false, switching: false, status: "idle" });
    expect(await notices()).toEqual(['Another chat ("Boss", c9) moved this chat\'s new terminals to Mac.']);
    await resumesOnNextMessage();
    await expect.poll(() => JSON.stringify(t.runtime().sent)).toContain("new terminals now open on Mac");
    // Kept until the runtime has opened the conversation: a Stop before that drops the message.
    expect((await record()).terminalMoved).toBeDefined();
    t.runtime().emit(init);
    await expect.poll(async () => (await record()).terminalMoved).toBeUndefined();
    await t.broker.sendMessage("c1", "again");
    await expect.poll(() => t.runtime().sent.length).toBe(2);
    expect(JSON.stringify(t.runtime().sent[1])).not.toContain("new terminals now open");
  });

  it("lets the chat move itself mid-turn: the turn finishes first, and nobody is told", async () => {
    await traced({ terminalBackends: machines() });
    await t.start();
    t.runtime().emit(init);
    expect(await t.broker.setTerminalLocation("c1", MAC, { kind: "self" })).toMatchObject({ restart: "after-turn" });
    expect(live()).toMatchObject({ started: true, pendingPolicyRestart: true });
    await t.finish("c1");
    await expect.poll(() => live().started).toBe(false);
    expect(await notices()).toEqual([]);
    expect((await record()).terminalMoved).toBeUndefined();
  });

  it("does not restart when the pin changes and the place does not", async () => {
    await traced({ terminalBackends: machines() });
    await idleChat();
    expect(await t.broker.setTerminalLocation("c1", "local", { kind: "self" })).toMatchObject({ changed: false });
    expect((await record()).terminalBackend).toBe("local");
    expect(live().started).toBe(true);
  });

  it("does the same when a person saved the pin on the chat, without a notice", async () => {
    await traced({ terminalBackends: machines() });
    await idleChat();
    await t.store.patchChat("c1", { terminalBackend: MAC });
    await t.broker.terminalPinSaved("c1", undefined);
    expect(live().started).toBe(false);
    expect((await record()).terminalMoved).toContain("The user changed");
    expect(await notices()).toEqual([]);
    await expect(t.broker.terminalPinSaved("nobody", undefined)).resolves.toBeUndefined();
  });

  it("holds a message sent while the runtime is being retired", async () => {
    await traced({ terminalBackends: machines() });
    await idleChat();
    const before = t.specs.length;
    const moving = t.broker.setTerminalLocation("c1", MAC, { kind: "user" });
    await expect.poll(() => live().personaChange ?? !live().started).toBeTruthy();
    await t.broker.sendMessage("c1", "quick");
    await moving;
    await expect.poll(() => t.specs.length).toBe(before + 1);
    await expect.poll(() => JSON.stringify(t.runtime().sent)).toContain("quick");
  });

  it("drops an earlier note when the chat then moves itself", async () => {
    await traced({ terminalBackends: machines() });
    await t.start();
    await t.broker.setTerminalLocation("c1", MAC, { kind: "user" });
    expect((await record()).terminalMoved).toContain("Mac");
    await t.broker.setTerminalLocation("c1", "local", { kind: "self" });
    expect((await record()).terminalMoved).toBeUndefined();
  });

  it("registers a dormant chat that has a conversation, so its agent is still told", async () => {
    await traced({ terminalBackends: machines() });
    await t.store.saveChat({
      id: "old", projectId: "p1", title: "T", harness: "codex", sessionId: "s9", worktrees: [], prs: [], createdAt: 1,
    } as never);
    await t.broker.terminalPinSaved("old", MAC);
    expect((await record("old")).terminalMoved).toContain("this computer");
    expect(live("old").started).toBe(false);
  });

  it("holds a message that was queued behind the turn until the deferred restart is over", async () => {
    await traced({ terminalBackends: machines() });
    await t.start();
    t.runtime().emit(init);
    await t.broker.setTerminalLocation("c1", MAC, { kind: "user" });
    const before = t.specs.length;
    const old = t.runtime();
    await t.broker.sendMessage("c1", "run it there", { sendMode: "queue" });
    old.emit({ type: "turn-end", ok: true, subtype: "success" });
    await expect.poll(() => t.specs.length).toBe(before + 1);
    await expect.poll(() => JSON.stringify(t.runtime().sent)).toContain("run it there");
    expect(JSON.stringify(old.sent)).not.toContain("run it there");
  });

  it("tells the agent after all when the message carrying the note was stopped before it was read", async () => {
    await traced({ terminalBackends: machines() });
    await idleChat();
    await t.broker.setTerminalLocation("c1", MAC, { kind: "user" });
    const before = t.specs.length;
    await t.broker.sendMessage("c1", "dropped");
    await expect.poll(() => t.specs.length).toBe(before + 1);
    await t.broker.interrupt("c1");
    await t.broker.sendMessage("c1", "second");
    await expect.poll(() => t.specs.length).toBe(before + 2);
    await expect.poll(() => JSON.stringify(t.runtime().sent)).toContain("new terminals now open on Mac");
  });
});
