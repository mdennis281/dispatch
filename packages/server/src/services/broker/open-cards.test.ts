/** The cards a chat is waiting on: what is published when one opens and closes, and what the waiting side is told. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessQuestion } from "../../harness/types.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

let t: ScriptedBroker;
afterEach(async () => {
  vi.restoreAllMocks();
  await t.dispose();
});

const CARD_EVENTS = ["chat-status", "permission-request", "permission-resolved", "attention-add", "attention-resolve"];
/** What the client was told about c1's cards since the last call, in order, without the clock. */
let seen = 0;
function news(): Record<string, unknown>[] {
  const fresh = t.events.slice(seen).filter((e) => CARD_EVENTS.includes(e.type));
  seen = t.events.length;
  return JSON.parse(JSON.stringify(fresh, (k, v) => (k === "createdAt" ? undefined : v)));
}
/** A chat gives up its slot while a card is open, so its answer queues for one, if only for an instant. */
const REQUEUED = (status: string) =>
  ({ type: "chat-status", chatId: "c1", status, activity: { state: "tool", label: "back in the queue for a slot" }, queued: 0 });
/** A chat mid-turn, with everything the start published already read. */
async function running(chat: Parameters<ScriptedBroker["start"]>[0] = {}): Promise<void> {
  seen = 0;
  await t.start(chat);
  news();
}
const ask = (requestId: string, over: Record<string, unknown> = {}) =>
  t.runtime().emit({ type: "permission-request", requestId, toolName: "mcp__x__y", input: { a: 1 }, ...over } as never);
const open = (n: number) => expect.poll(() => t.broker.pendingPermissionSnapshot().length).toBe(n);
const cardRows = async () => (await t.rows("c1")).filter((r) => r.kind === "permission") as Record<string, unknown>[];
const status = () => t.broker.getStatus("c1");

const QUESTIONS: HarnessQuestion[] = [
  { id: "q1", header: "Colour", question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] },
  { id: "q2", header: "Sizes", question: "Which sizes?", multiSelect: true, options: [{ label: "S" }, { label: "M" }] },
  { id: "q3", header: "Name", question: "Which name?", allowOther: true, options: [] },
] as unknown as HarnessQuestion[];

describe("a prompt the runtime raised", () => {
  it("is announced as a status, a card and an attention item, in that order", async () => {
    t = await scriptedBroker();
    await running();
    ask("r1", { title: "Run y?", displayName: "Y", description: "does y" });
    await open(1);
    expect(news()).toEqual([
      { type: "chat-status", chatId: "c1", status: "awaiting-input", activity: { state: "awaiting", label: "Run y?", toolName: "mcp__x__y" }, queued: 0 },
      { type: "permission-request", chatId: "c1", request: { id: "r1", chatId: "c1", toolName: "mcp__x__y", input: { a: 1 }, displayName: "Y", title: "Run y?", description: "does y" } },
      { type: "attention-add", item: { id: "att-perm-r1", chatId: "c1", kind: "permission", summary: "Run y?", projectId: "p1", permissionRequestId: "r1" } },
    ]);
    ask("r2");
    await open(2);
    expect(news()).toMatchObject([
      { activity: { label: "Allow mcp__x__y?" } }, { request: { id: "r2" } }, { item: { summary: "Permission: mcp__x__y" } },
    ]);
  });

  it("hands the answer to the runtime as given, and the chat runs on once the last card is closed", async () => {
    t = await scriptedBroker();
    await running();
    const told = vi.spyOn(t.runtime(), "resolvePermission");
    ask("r1", { title: "Run y?" });
    ask("r2");
    await open(2);
    news();

    const yes = { decision: "allow", updatedInput: { a: 2, answers: { q: "v", n: 3 } }, message: "go" } as const;
    expect(t.broker.resolvePermission("r1", yes)).toBe(true);
    expect(news()).toEqual([
      REQUEUED("awaiting-input"),
      { type: "permission-resolved", chatId: "c1", requestId: "r1", decision: "allow" },
      { type: "attention-resolve", id: "att-perm-r1", chatId: "c1" },
    ]);
    expect(status()).toBe("awaiting-input");

    expect(t.broker.resolvePermission("r2", { decision: "deny" })).toBe(true);
    // The slot the first answer got is still reserved, so this one does not queue again.
    expect(news()).toMatchObject([
      { type: "permission-resolved", decision: "deny" }, { type: "attention-resolve" },
      { type: "chat-status", status: "running", activity: { state: "responding" } },
    ]);
    await expect.poll(() => told.mock.calls).toEqual([["r1", yes], ["r2", { decision: "deny" }]]);

    ask("r3");
    await open(1);
    news();
    t.broker.resolvePermission("r3", { decision: "allow" });
    expect(news().at(-1)).toMatchObject({ status: "running", activity: { state: "tool" } });

    await expect.poll(async () => (await cardRows()).length).toBe(3);
    const [first, second] = await cardRows();
    // Only text answers are put on the row, over the input the runtime sent.
    expect(first).toMatchObject({ requestId: "r1", toolName: "mcp__x__y", input: { a: 1, answers: { q: "v" } }, decision: "allow", title: "Run y?", message: "go" });
    expect(second).toMatchObject({ requestId: "r2", input: { a: 1 }, decision: "deny" });
    expect(second).not.toHaveProperty("message");
    // Answered once: every later answer finds nothing.
    expect([
      t.broker.resolvePermission("r1", yes), t.broker.answerQuestion("r1", { answer: "x" }), t.broker.declineQuestion("r1"), t.broker.touchQuestion("c1", "r1"),
    ]).toEqual([false, false, false, false]);
  });

  it("a question's answers go back by question id, and to the transcript by question text", async () => {
    t = await scriptedBroker();
    await running();
    const told = vi.spyOn(t.runtime(), "resolveQuestion");
    t.runtime().emit({ type: "question-request", requestId: "q", questions: QUESTIONS } as never);
    await open(1);
    expect(news()).toMatchObject([
      { status: "awaiting-input", activity: { label: "Which colour?", toolName: "AskUserQuestion" } },
      { request: { toolName: "AskUserQuestion" } }, { item: { kind: "question", summary: "Which colour?" } },
    ]);
    const image = { id: "a1", path: "assets/a1.png" };
    expect(t.broker.answerQuestion("q", {
      answers: [
        { questionIndex: 0, optionId: "Red", notes: " bright " },
        { questionIndex: 1, answer: "S, M,", images: [image] },
        { questionIndex: 2, answer: "" }, { questionIndex: 9, answer: "nobody asked" },
      ],
    })).toBe(true);
    await expect.poll(() => told.mock.calls.length).toBe(1);
    const [id, answers] = told.mock.calls[0] as unknown as [string, Record<string, unknown>[]];
    expect([id, answers.map((a) => [a.questionId, a.selected])]).toEqual(["q", [["q1", ["Red"]], ["q2", ["S", "M"]]]]);
    expect(answers[0]!.notes).toBe("bright");
    await expect.poll(async () => (await cardRows()).length).toBe(1);
    const [row] = await cardRows();
    const said = (row!.input as { answers: Record<string, string> }).answers;
    expect(Object.keys(said)).toEqual(["Which colour?", "Which sizes?"]);
    expect(said["Which colour?"]).toMatch(/^Red.*bright/s);
    // An image reaches the agent as a path inside the answer's notes, and the transcript as itself.
    expect(said["Which sizes?"]).toMatch(/^S, M.*a1\.png$/s);
    expect(row).toMatchObject({ decision: "allow", message: `Colour: ${said["Which colour?"]} · Sizes: ${said["Which sizes?"]}`, images: [image] });

    // A single answer has no header in front, and no answer at all still closes the card.
    t.runtime().emit({ type: "question-request", requestId: "one", questions: [QUESTIONS[0]] } as never);
    await open(1);
    t.broker.answerQuestion("one", { answer: "Blue" });
    t.runtime().emit({ type: "question-request", requestId: "none", questions: [QUESTIONS[0]] } as never);
    await open(1);
    t.broker.answerQuestion("none", {});
    await expect.poll(async () => (await cardRows()).slice(1).map((r) => [r.message, (r.input as { answers?: unknown }).answers]))
      .toEqual([["Blue", { "Which colour?": "Blue" }], [undefined, undefined]]);
    expect(told.mock.calls.slice(1)).toEqual([["one", [{ questionId: "q1", selected: ["Blue"], notes: undefined }]], ["none", []]]);
  });
});

describe("a card Dispatch raised itself", () => {
  const question = [{ header: "H", question: "Ready?", options: [{ label: "Yes" }, { label: "No" }] }];

  it("is not shown at all when its caller has already gone", async () => {
    t = await scriptedBroker();
    await running();
    const gone = await t.broker.askUser("c1", question, undefined, AbortSignal.abort());
    expect(gone).toEqual({ status: "declined", message: "Question caller disconnected before an answer was submitted." });
    expect(news()).toMatchObject([REQUEUED("running"), { type: "permission-resolved", decision: "deny" }, { type: "attention-resolve" }]);
    expect(t.broker.pendingPermissionSnapshot()).toEqual([]);
    expect(status()).toBe("running");
  });

  it("is declined with a reason when the human says no, or answers with a message instead", async () => {
    t = await scriptedBroker();
    await running();
    const first = t.broker.askUser("c1", question);
    expect(t.broker.declineQuestion((await t.card()).id)).toBe(true);
    expect(await first).toEqual({ status: "declined", message: "The user declined to answer this question." });

    const second = t.broker.askUser("c1", question);
    ask("gate");
    await open(2);
    await t.broker.sendMessage("c1", "never mind");
    expect(await second).toEqual({ status: "declined", message: "The user dismissed this question and replied with a message instead." });
    // A permission is not a question: it stays up, and nothing a question's card can do applies to it.
    expect(t.broker.pendingPermissionSnapshot().map((r) => r.id)).toEqual(["gate"]);
    expect(t.broker.touchQuestion("c1", "gate")).toBe(false);
    expect(t.broker.touchQuestion("nobody", "gate")).toBe(false);
  });

  it("an answer that keeps the questions open leaves them open", async () => {
    t = await scriptedBroker();
    await running();
    const asked = t.broker.askUser("c1", question);
    const { id } = await t.card();
    await t.broker.sendMessage("c1", "by the way", { keepPendingQuestions: true });
    expect(t.broker.answerQuestion(id, { optionId: "Yes" })).toBe(true);
    expect(await asked).toEqual({ status: "answered", answers: { "Ready?": "Yes" } });
  });
});

describe("when the session goes away under its cards", () => {
  it("everyone waiting hears no, the client drops every card, and the transcript claims no decision", async () => {
    t = await scriptedBroker();
    await running();
    const told = vi.spyOn(t.runtime(), "resolvePermission");
    ask("r1");
    await open(1);
    const asked = t.broker.askUser("c1", [{ header: "H", question: "Ready?", options: [] }], 60);
    await open(2);
    const own = t.broker.pendingPermissionSnapshot()[1]!.id;
    news();
    await t.broker.stop("c1");
    expect(told.mock.calls).toEqual([["r1", { decision: "deny", message: "Session stopped." }]]);
    expect(await asked).toEqual({ status: "declined", message: "Session stopped." });
    expect(news().slice(0, 4)).toEqual([
      { type: "permission-resolved", chatId: "c1", requestId: "r1", decision: "deny" },
      { type: "attention-resolve", id: "att-perm-r1", chatId: "c1" },
      { type: "permission-resolved", chatId: "c1", requestId: own, decision: "deny" },
      { type: "attention-resolve", id: `att-perm-${own}`, chatId: "c1" },
    ]);
    expect(t.broker.pendingPermissionSnapshot()).toEqual([]);
    expect(await cardRows()).toEqual([]);
  });
});

describe("the open cards", () => {
  it("are listed for every chat, oldest first in each", async () => {
    t = await scriptedBroker();
    await running();
    ask("a1");
    await open(1);
    await t.start({ id: "c2" });
    ask("b1");
    await open(2);
    ask("b2");
    await open(3);
    expect(t.broker.pendingPermissionSnapshot().map((r) => [r.chatId, r.id])).toEqual([["c1", "a1"], ["c2", "b1"], ["c2", "b2"]]);
    expect(t.broker.getSession("c2")?.pendingPermissionIds).toEqual(["b1", "b2"]);
  });
});
