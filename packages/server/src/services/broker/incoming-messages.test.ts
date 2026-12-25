/**
 * What happens to a message between being sent and reaching the runtime: whether it waits, what is refused, what the
 * transcript row says, and what the model gets with it that the person did not type. Driven through the broker.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Chat, ChatMessage, MetricEvent } from "@dispatch/shared";
import type { LiveSession } from "./live-session.js";
import type { SessionBrokerOptions } from "./options.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";
import { traceOf, type Trace } from "./trace.testkit.js";

// The default is a second, which these waits outlast on a machine that is busy.
vi.setConfig({ expect: { poll: { timeout: 10_000 } } });

let t: ScriptedBroker;
let trace: Trace;
afterEach(async () => {
  vi.restoreAllMocks();
  await t.dispose();
});

const init = { type: "init", sessionId: "s1", model: "m" } as const;
const live = (id = "c1") => (t.broker as unknown as { sessions: Map<string, LiveSession> }).sessions.get(id)!;
const sent = () => t.runtime().sent;
const lastRow = async () => (await t.rows("c1")).filter((r) => r.kind === "user").at(-1) as Extract<ChatMessage, { kind: "user" }>;
const pendingShown = () => t.events.flatMap((e) => (e.type === "chat-status" ? [e.pending] : [])).at(-1);

async function traced(over: Partial<SessionBrokerOptions> = {}): Promise<void> {
  t = await scriptedBroker(over);
  trace = traceOf(t, { rows: true });
}
/** A chat in the middle of its first turn, its conversation open. */
async function busyChat(chat: Partial<Chat> = {}): Promise<void> {
  await t.start(chat);
  t.runtime().emit(init);
  await expect.poll(() => live().opening).toBeUndefined();
  await trace.take();
}
/** A chat whose first turn is over and whose runtime is still there. */
async function idleChat(chat: Partial<Chat> = {}): Promise<void> {
  await t.start(chat);
  await t.finish("c1", init);
  await trace.take();
}

describe("a message to an idle chat", () => {
  it("is written down before the runtime gets it, and takes back \"your turn\"", async () => {
    await traced();
    await idleChat();
    await t.broker.sendMessage("c1", "hello");
    expect(await trace.take()).toEqual(["row user", "attention resolved", "runtime send hello", "status running"]);
    const row = await lastRow();
    expect(row).toMatchObject({ text: "hello", effort: "medium", turn: 1, sessionId: "s1", harness: "codex" });
    for (const absent of ["steering", "origin", "parts", "peer", "channel", "clientId", "images"]) expect(row).not.toHaveProperty(absent);
    expect(sent().at(-1)).toEqual({ text: "hello", images: undefined, priority: "next", effort: "medium" });
    expect((await t.store.getChat("c1"))!.lastUserMessageAt).toBeLessThan(row.ts);
  });

  it("is refused for a chat the broker does not have", async () => {
    await traced();
    await expect(t.broker.sendMessage("nope", "hello")).rejects.toThrow("No live session for chat nope");
  });

  it("is refused before it is written when the provider cannot run it, and let through to a turn it already runs", async () => {
    await traced();
    await idleChat();
    const harnesses = (t.broker as unknown as { harnesses: { resolve: () => Promise<unknown> } }).harnesses;
    vi.spyOn(harnesses, "resolve").mockResolvedValue({ ok: false, unavailable: { code: "provider-unavailable", message: "gone", provider: "codex" } });
    await expect(t.broker.sendMessage("c1", "hello")).rejects.toMatchObject({ code: "provider-unavailable" });
    expect(await trace.take()).toEqual([]);
    vi.mocked(harnesses.resolve).mockRestore();
    await t.broker.sendMessage("c1", "one");
    vi.spyOn(harnesses, "resolve").mockResolvedValue({ ok: false, unavailable: { code: "provider-unavailable", message: "gone", provider: "codex" } });
    await t.broker.sendMessage("c1", "two");
    expect(sent().map((m) => m.text)).toEqual(["go", "one", "two"]);
  });

  it("starts from the level the chat inherits, and says so on its row", async () => {
    await traced();
    await t.store.updateSettings((s) => ({ ...s, harness: { ...s.harness, defaults: { codex: { effort: "high" } } } }) as typeof s);
    await t.start({ effort: undefined });
    expect(await lastRow()).toMatchObject({ text: "go", effort: "high" });
    expect(sent()[0]).toMatchObject({ effort: "high" });
  });

  it("puts out the \"PR done\" mark, even when that cannot be saved", async () => {
    await traced();
    await idleChat();
    live().prWatchSettled = true;
    vi.spyOn(t.store, "patchChat").mockRejectedValueOnce(new Error("disk full"));
    await t.broker.sendMessage("c1", "hello");
    expect(live().prWatchSettled).toBe(false);
    expect((await trace.take()).filter((s) => s.startsWith("error"))).toEqual([]);
  });

  it("still reaches the runtime when its row cannot be written", async () => {
    await traced();
    await idleChat();
    vi.spyOn(t.store, "appendMessage").mockRejectedValueOnce(new Error("disk full"));
    await t.broker.sendMessage("c1", "hello");
    expect(await trace.take()).toEqual([
      "error: failed to persist message (disk full)", "attention resolved", "runtime send hello", "status running",
    ]);
  });

  it("carries the caller's own breakdown and id onto the row", async () => {
    await traced();
    await idleChat();
    const parts = [{ kind: "text" as const, text: "brief" }, { kind: "context" as const, label: "Issue", text: "body" }];
    await t.broker.sendMessage("c1", "brief\n\nbody", { parts, clientId: "tab-1" });
    expect(await lastRow()).toMatchObject({ parts, clientId: "tab-1" });
  });
});

describe("a message to a chat in the middle of a turn", () => {
  it("steers it: the row says so, and whoever waits on the turn is woken once the runtime has it", async () => {
    await traced();
    await busyChat();
    const woken: string[] = [];
    const once = () => {
      live().steerListeners.delete(once);
      woken.push(`once, after ${sent().length} messages`);
    };
    live().steerListeners.add(() => { throw new Error("a broken wait"); });
    live().steerListeners.add(once);
    live().steerListeners.add(() => void woken.push("always"));
    await t.broker.sendMessage("c1", "also", "now");
    expect(await trace.take()).toEqual(["row user", "runtime send also", "status running"]);
    expect(woken).toEqual(["once, after 2 messages", "always"]);
    expect(await lastRow()).toMatchObject({ steering: true });
    expect(sent().at(-1)).toMatchObject({ text: "also", priority: "now" });
    // A message that opens a turn wakes nobody.
    await t.finish("c1");
    await t.broker.sendMessage("c1", "fresh");
    expect(woken).toHaveLength(2);
  });

  it("asked to wait, touches nothing until the turn is over, then goes in order as one turn", async () => {
    await traced();
    await busyChat();
    await t.broker.sendMessage("c1", "first", { sendMode: "queue", effort: "high" });
    await t.broker.sendMessage("c1", "second", { sendMode: "queue" });
    expect(await trace.take()).toEqual(["status running", "status running"]);
    expect(pendingShown()).toBe(2);
    expect(live()).toMatchObject({ effort: "medium", outbox: [] });
    t.runtime().emit({ type: "turn-end", ok: true, subtype: "success" });
    await expect.poll(() => sent().map((m) => m.text)).toEqual(["go", "first", "second"]);
    expect((await trace.take()).filter((s) => !s.startsWith("status"))).toEqual([
      "row result", "attention idle", 'runtime setEffort "high"', "row user", "attention resolved", "runtime send first",
      "row user", "runtime send second",
    ]);
    expect(live().pendingSends).toEqual([]);
  });

  it("asked to cut in, waits the same way and stops the turn, without dropping what the runtime still holds", async () => {
    await traced();
    await busyChat();
    const dropPending = vi.fn();
    Object.assign(t.runtime(), { dropPending });
    await t.broker.sendMessage("c1", "stop that", { sendMode: "interrupt" });
    expect(await trace.take()).toEqual(["runtime interrupt", "notice: Interrupted.", "status running"]);
    expect(dropPending).not.toHaveBeenCalled();
    t.runtime().emit({ type: "turn-end", ok: false, subtype: "interrupted" });
    await expect.poll(() => sent().at(-1)!.text).toBe("stop that");
  });

  it("asked to cut in while the conversation is still being opened, only waits", async () => {
    await traced();
    await t.start();
    await trace.take();
    await t.broker.sendMessage("c1", "stop that", { sendMode: "interrupt" });
    expect(await trace.take()).toEqual(["status running"]);
    expect(pendingShown()).toBe(1);
  });

  it.each(["queue", "interrupt"] as const)("asked to %s with no turn to wait for, just goes", async (sendMode) => {
    await traced();
    await idleChat();
    await t.broker.sendMessage("c1", "hello", { sendMode });
    expect(await trace.take()).toEqual(["row user", "attention resolved", "runtime send hello", "status running"]);
  });

  it("answers an open question by dismissing it, unless told to leave it or to wait", async () => {
    await traced();
    await busyChat();
    t.runtime().emit({ type: "question-request", requestId: "q", questions: [{ id: "q1", question: "Which?", options: [] }] } as never);
    await t.card();
    await trace.take();
    await t.broker.sendMessage("c1", "later", { sendMode: "queue" });
    await t.broker.sendMessage("c1", "by the way", { keepPendingQuestions: true });
    expect(t.broker.pendingPermissionSnapshot()).toHaveLength(1);
    await t.broker.sendMessage("c1", "never mind");
    expect(t.broker.pendingPermissionSnapshot()).toEqual([]);
    const answered = (await t.rows("c1")).find((r) => r.kind === "permission");
    expect(answered).toMatchObject({
      decision: "deny", message: "The user dismissed this question and replied with a message instead.",
    });
  });
});

describe("what goes to the model that nobody typed", () => {
  const peer = { chatId: "c9", title: "Audit" };

  it("says when a message is from another chat, on the row and to the model", async () => {
    await traced();
    await idleChat();
    await t.broker.sendMessage("c1", "please look", { peer });
    const row = await lastRow();
    expect(row).toMatchObject({ origin: "peer", peer, text: "please look" });
    expect(row.parts).toEqual([
      { kind: "text", text: "please look" },
      { kind: "context", label: "Sender attribution — another chat", text: expect.stringContaining("from ANOTHER CHAT") },
    ]);
    const got = sent().at(-1)!.text;
    expect([got.indexOf(row.parts![1]!.text) >= 0, got.endsWith("\n\nplease look")]).toEqual([true, true]);
  });

  it("says when it is from an integration, and keeps the sender's card on an empty one", async () => {
    await traced();
    await idleChat();
    const channel = { name: "Grok", trust: "owner" as const };
    await t.broker.sendMessage("c1", "", { channel: channel as never });
    const row = await lastRow();
    expect(row).toMatchObject({ origin: "channel", channel });
    expect(row.parts).toMatchObject([
      { kind: "text", text: "" }, { kind: "context", label: "Sender attribution — integration" },
    ]);
    expect(row).not.toHaveProperty("peer");
  });

  it("shows the model a picture, and gives it the path of any other file", async () => {
    await traced();
    await idleChat();
    const images = [
      { id: "a", path: "assets/shot.png", mimeType: "image/png" }, { id: "b", path: "assets/log.txt", mimeType: "text/plain", alt: "log.txt" },
    ];
    await t.broker.sendMessage("c1", "see these", { images: images as never });
    const row = await lastRow();
    expect(row.images).toEqual(images);
    expect(row.parts).toEqual([
      { kind: "text", text: "see these" },
      { kind: "context", label: "Attachment paths", text: expect.stringMatching(/- log\.txt \(missing\): .*log\.txt/) },
    ]);
    const got = sent().at(-1)!;
    expect(got.images).toMatchObject([{ id: "a" }]);
    expect(got.text).toBe(`see these\n\n${row.parts![1]!.text}`);
  });

  describe("project memory", () => {
    type Asked = { projectId: string; text: string; exclude: string[]; limit?: number; fullLimit?: number; charBudget?: number };
    let asked: Asked[];
    let used: MetricEvent[];

    /** A memory that answers what the test says, put on a chat that is already running. */
    async function withMemory(answer: () => unknown, agentContext?: () => unknown): Promise<void> {
      asked = [];
      used = [];
      await traced({ metrics: { record: (e: MetricEvent) => void used.push(e), openSpan: () => {}, closeSpan: () => {} } as never });
      await idleChat();
      Object.assign(t.broker, {
        agentContext,
        memory: {
          surfaceFor: async (projectId: string, text: string, { exclude, ...limits }: { exclude: Set<string> }) => {
            asked.push({ projectId, text, exclude: [...exclude], ...limits });
            return answer();
          },
        },
      });
      used.length = 0;
    }
    const surfaced = (names: string[], pointed: string[] = []) => ({ names, pointed, block: `<memory>${[...names, ...pointed].join()}</memory>` });

    it("goes in front of the message, is shown on the row, and is given in full once", async () => {
      const answers = [surfaced(["a"], ["b"]), surfaced([], ["b"]), undefined];
      const budget = { memory: { surfaceLimit: { effective: 5 }, fullLimit: { effective: 2 }, charBudget: { effective: 900 } } };
      await withMemory(() => answers.shift(), () => budget);
      await t.broker.sendMessage("c1", "one");
      expect((await lastRow()).parts).toEqual([
        { kind: "text", text: "one" },
        { kind: "context", label: "2 project memories surfaced — 1 in full", text: "<memory>a,b</memory>" },
      ]);
      expect(sent().at(-1)!.text).toBe("<memory>a,b</memory>\n\none");
      await t.broker.sendMessage("c1", "two");
      expect((await lastRow()).parts![1]).toMatchObject({ label: "1 project memory surfaced — names only" });
      await t.broker.sendMessage("c1", "three");
      expect(await lastRow()).not.toHaveProperty("parts");
      const limits = { limit: 5, fullLimit: 2, charBudget: 900 };
      expect(asked).toEqual([
        { projectId: "p1", text: "one", exclude: [], ...limits },
        // Only what was given in full is spent: a name can still arrive whole later.
        { projectId: "p1", text: "two", exclude: ["a"], ...limits },
        { projectId: "p1", text: "three", exclude: ["a"], ...limits },
      ]);
      expect(used.map((u) => [u.category, u.identifier, u.detail])).toEqual([
        ["memory", "a", "surfaced"], ["memory", "b", "pointed"], ["memory", "b", "pointed"],
      ]);
    });

    it.each([
      ["the search breaks", () => { throw new Error("index gone"); }, undefined],
      ["its limits cannot be read", () => surfaced(["a"]), () => { throw new Error("bad manifest"); }],
    ])("never holds a message up when %s", async (_why, answer, agentContext) => {
      await withMemory(answer, agentContext);
      await t.broker.sendMessage("c1", "one");
      expect(sent().at(-1)!.text).toBe("one");
      expect(await lastRow()).not.toHaveProperty("parts");
      expect(live().surfacedMemories.size).toBe(0);
    });

    it("is not searched for a message with no words, or a chat with no project", async () => {
      await withMemory(() => surfaced(["a"]));
      await t.broker.sendMessage("c1", "  \n");
      live().projectId = "";
      await t.broker.sendMessage("c1", "words");
      expect(asked).toEqual([]);
    });
  });
});
