/** The questions Dispatch's own tools put to the human, and what each tool hears back. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ISSUE_HANDLE_KIND, type Chat } from "@dispatch/shared";
import type { SessionBrokerOptions } from "./options.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

let t: ScriptedBroker;
afterEach(async () => {
  vi.restoreAllMocks();
  await t.dispose();
});

const config = (over: Record<string, unknown>): SessionBrokerOptions["projectConfig"] =>
  ({
    getAgent: () => null, getMode: () => null, getMcpServers: () => ({}), getSkills: () => [],
    buildInstructionsInjection: () => null, ...over,
  }) as never;
const target = { id: "p1", name: "Dispatch" } as never;
const spawn = (over: Record<string, unknown> = {}) => ({ prompt: "do it", ...over }) as never;

describe("a yes or no", () => {
  it("is never a yes without a live session, and passes on what the human said", async () => {
    t = await scriptedBroker();
    const opts = { toolName: "deploy", title: "Deploy?", description: "to prod", input: { env: "prod" } };
    expect(await t.broker.requestApproval("c1", opts)).toEqual({ approved: false, message: "no live session to ask through" });
    await t.start();
    const first = t.broker.requestApproval("c1", opts);
    const card = await t.card();
    expect(card).toMatchObject({ toolName: "deploy", displayName: "deploy", title: "Deploy?", description: "to prod", input: { env: "prod" } });
    t.broker.resolvePermission(card.id, { decision: "allow" });
    expect(await first).toEqual({ approved: true });
    const second = t.broker.requestApproval("c1", { toolName: "deploy", title: "Deploy?" });
    t.broker.resolvePermission((await t.card()).id, { decision: "deny", message: "not today" });
    expect(await second).toEqual({ approved: false, message: "not today" });
    const third = t.broker.requestApproval("c1", { toolName: "deploy", title: "Deploy?" });
    t.broker.resolvePermission((await t.card()).id, { decision: "deny" });
    expect(await third).toEqual({ approved: false, message: "Denied by user." });
  });
});

describe("consent to start a chat", () => {
  it("the project's word goes before the app's, and silence means ask", async () => {
    const policy: { project?: boolean } = {};
    t = await scriptedBroker({ projectConfig: config({ getSpawnAutoApprove: () => policy.project }) });
    const auto = async (project: boolean | undefined, app: boolean | undefined) => {
      policy.project = project;
      await t.store.updateSettings((s) => ({ ...s, spawnChat: app === undefined ? undefined : { autoApprove: app } }) as typeof s);
      // No live session to ask through, so "ask" comes back as a refusal.
      return (await t.broker.consentToSpawn("c1", spawn(), target)).approved;
    };
    expect([await auto(true, false), await auto(undefined, true), await auto(false, true), await auto(undefined, undefined)])
      .toEqual([true, true, false, false]);
  });

  it("a chat working through issues may start others in its own project only", async () => {
    t = await scriptedBroker();
    await t.store.saveChat({
      id: "c1", projectId: "p1", title: "T", modeId: "auto", effort: "low", harness: "codex", worktrees: [], prs: [], createdAt: 1,
      purpose: { kind: ISSUE_HANDLE_KIND, key: "o/r#1" },
    } as unknown as Chat);
    expect(await t.broker.consentToSpawn("c1", spawn(), target)).toEqual({ approved: true, auto: true });
    expect(await t.broker.consentToSpawn("c1", spawn(), { id: "p2", name: "Other" } as never)).toMatchObject({ approved: false, auto: false });
  });

  it("shows the reason, the title and the start of the brief, and hands over the whole request", async () => {
    t = await scriptedBroker();
    await t.start();
    const prompt = "x".repeat(700);
    const asked = t.broker.consentToSpawn("c1", spawn({ prompt, reason: "it is big", title: "Part 2" }), target);
    const card = await t.card();
    expect(card).toMatchObject({
      toolName: "spawn_chat", title: "Start a new chat in Dispatch?", input: { prompt, reason: "it is big", title: "Part 2" },
      description: `Why: it is big\nTitle: Part 2\nBrief: ${"x".repeat(600)}…`,
    });
    t.broker.resolvePermission(card.id, { decision: "allow" });
    expect(await asked).toEqual({ approved: true, auto: false, message: undefined });
    const bare = t.broker.consentToSpawn("c1", spawn(), target);
    const second = await t.card();
    expect(second.description).toBe("Brief: do it");
    t.broker.resolvePermission(second.id, { decision: "deny", message: "no" });
    expect(await bare).toEqual({ approved: false, auto: false, message: "no" });
  });
});

describe("consent to schedule a chat", () => {
  const request = (over: Record<string, unknown> = {}) =>
    ({ isNew: true, schedule: { id: "audit", name: "Audit", cron: "0 9 * * *", prompt: "look", ...over } }) as never;

  it("follows the setting for spawned chats, and a project that allows none refuses it", async () => {
    const policy = { auto: true, max: 1 };
    t = await scriptedBroker({ projectConfig: config({ getSpawnAutoApprove: () => policy.auto, getSpawnMaxDepth: () => policy.max }) });
    expect(await t.broker.consentToSchedule("c1", request(), target)).toEqual({ approved: true, auto: true });
    policy.max = 0;
    expect(await t.broker.consentToSchedule("c1", request(), target)).toMatchObject({ approved: false });
  });

  it("shows when it runs, in which chat and under which mode", async () => {
    t = await scriptedBroker();
    await t.start();
    const asked = t.broker.consentToSchedule("c1", request({ reuseChat: true, modeId: "yolo" }), target);
    const card = await t.card();
    expect(card).toMatchObject({ toolName: "schedule_write", title: "Schedule a chat in Dispatch?" });
    expect(card.description).toContain("Every run continues the same chat.\nMode: yolo\nPrompt: look");
    t.broker.resolvePermission(card.id, { decision: "deny", message: "no" });
    expect(await asked).toEqual({ approved: false, auto: false, message: "no" });
  });
});

describe("how deep chats may nest", () => {
  it("counts the caller's depth against the project's limit, and reads an unknown depth as none", async () => {
    let depth: () => Promise<number> = async () => 1;
    const limit: { max?: number } = { max: 2 };
    t = await scriptedBroker({ chatNestingDepth: () => depth(), projectConfig: config({ getSpawnMaxDepth: () => limit.max }) });
    await t.start();
    const check = (request = spawn(), to = target, from = "c1") => t.broker.checkSpawnNesting(from, request, to);
    expect(await check()).toEqual({ allowed: true, depth: 1, maxDepth: 2 });
    depth = async () => 2;
    expect(await check()).toEqual({ allowed: false, depth: 2, maxDepth: 2 });
    for (const free of [check(spawn({ detached: true })), check(spawn(), { id: "p2", name: "Other" } as never), check(spawn(), target, "nobody")]) {
      expect(await free).toEqual({ allowed: true, depth: 0, maxDepth: 2 });
    }
    depth = () => Promise.reject(new Error("no index"));
    expect(await check()).toEqual({ allowed: true, depth: 0, maxDepth: 2 });
    limit.max = 0;
    expect(await check(spawn({ detached: true }))).toEqual({ allowed: false, depth: 0, maxDepth: 0 });
  });
});

describe("a review and a browser takeover", () => {
  const review = { title: "The change", summary: "S", screenshots: [], previewUrl: "http://localhost:1", prUrl: "https://github.com/o/r/pull/1" } as never;
  const takeover = { server: "playwright", reason: "log in" } as never;

  it("need a live session, and an answer that names an outcome", async () => {
    t = await scriptedBroker();
    const noSession = { status: "unavailable", message: "No live session is available to ask through." };
    expect(await t.broker.requestHumanReview("c1", review)).toEqual(noSession);
    expect(await t.broker.requestBrowserTakeover("c1", takeover)).toEqual(noSession);
    expect(await t.broker.askUser("c1", [])).toEqual(noSession);
    await t.start();

    const reviewed = t.broker.requestHumanReview("c1", review);
    const card = await t.card();
    expect(card).toMatchObject({
      toolName: "AskUserQuestion", displayName: "Review",
      input: { review: { title: "The change", summary: "S", screenshots: [], artifacts: [], previewUrl: "http://localhost:1", prUrl: "https://github.com/o/r/pull/1" } },
    });
    t.broker.resolvePermission(card.id, { decision: "allow" });
    expect(await reviewed).toEqual({ status: "dismissed", message: "The card was answered without a verdict." });

    const taken = t.broker.requestBrowserTakeover("c1", takeover);
    const second = await t.card();
    expect(second).toMatchObject({ toolName: "AskUserQuestion", displayName: "Browser takeover", input: { takeover: { server: "playwright", reason: "log in" } } });
    t.broker.resolvePermission(second.id, { decision: "allow" });
    expect(await taken).toEqual({ status: "dismissed", message: "The card was answered without picking an outcome." });
  });
});

describe("an answer whose call has already failed", () => {
  const ASK = "mcp__dispatch-confirm__ask_user";
  /** Ask, let the call fail on the agent's side, then answer. */
  async function answerLate(): Promise<unknown> {
    t.runtime().emit({ type: "tool-use", toolUseId: "u1", name: ASK, input: {} } as never);
    const asked = t.broker.askUser("c1", [{ header: "H", question: "Ready?", options: [{ label: "Yes" }] }]);
    const card = await t.card();
    t.runtime().emit({ type: "tool-result", toolUseId: "u1", ok: false, content: "timed out" } as never);
    await expect.poll(async () => (await t.rows("c1")).some((r) => r.kind === "tool_result")).toBe(true);
    t.broker.answerQuestion(card.id, { answer: "Yes" });
    return asked;
  }

  it("is sent as a message, word for word, and the tool still hears it", async () => {
    t = await scriptedBroker();
    await t.start();
    expect(await answerLate()).toEqual({ status: "answered", answers: { "Ready?": "Yes" } });
    const sent = (await t.rows("c1")).filter((r) => r.kind === "user").at(-1) as unknown as { parts: unknown[] };
    expect(sent.parts).toEqual([{
      kind: "brief", label: "Late answer", humanAction: true,
      text: "The human answered your `ask_user` question after that call had already failed on your side, so the answer never reached you:\n\n- **Ready?** — Yes\n\nAct on it now.",
    }]);
    expect(t.runtime().sent.at(-1)).toMatchObject({ priority: "next" });
  });

  it("says so when it cannot be sent", async () => {
    t = await scriptedBroker();
    await t.start();
    vi.spyOn(t.broker, "sendMessage").mockRejectedValue(new Error("gone"));
    await answerLate();
    expect(t.events.filter((e) => e.type === "error")).toEqual([
      { type: "error", chatId: "c1", message: "could not deliver a late answer to the chat", detail: "gone" },
    ]);
  });
});
