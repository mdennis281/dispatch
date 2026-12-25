/**
 * What can happen while a chat's process is still being started. A second message joins that start and never makes
 * another; ending the session calls the start off, whatever it was waiting for.
 */
import { access, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_UNAVAILABLE, providerFor, runtimeDeath, type Chat, type HarnessKind } from "@dispatch/shared";
import { HarnessRegistry } from "../../harness/index.js";
import { bundledSkills } from "../bundled-skills.js";
import { skillsTargetDir } from "../skill-materializer.js";
import type { LiveSession } from "./live-session.js";
import type { SessionBrokerOptions } from "./options.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

// The default is a second, which these waits outlast on a machine that is busy.
vi.setConfig({ expect: { poll: { timeout: 10_000 } } });

let t: ScriptedBroker;
afterEach(async () => {
  vi.restoreAllMocks();
  await t.dispose();
});

/** A chat with no process yet, and nothing for a send to look up in the settings. */
async function coldChat(): Promise<void> {
  const chat = await t.store.saveChat({
    id: "c1", projectId: "p1", title: "Untitled", modeId: "auto", effort: "medium", model: "m", harness: "codex",
    worktrees: [], prs: [], createdAt: 1,
  } as unknown as Chat);
  t.broker.create(chat);
}

/** Send two messages while the start is held at its first settings read. Returns what lets the start go on. */
async function twoSendsDuringTheStart(): Promise<() => void> {
  const read = t.store.settingsOrNull.bind(t.store);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const held = vi.spyOn(t.store, "settingsOrNull").mockImplementation(async () => {
    await gate;
    return read();
  });
  const before = t.specs.length;
  await t.broker.sendMessage("c1", "one");
  expect(t.broker.getStatus("c1")).toBe("running");
  await t.broker.sendMessage("c1", "two");
  expect(t.specs).toHaveLength(before);
  return () => {
    held.mockRestore();
    release();
  };
}

const sent = () => t.runtime().sent.map((m) => m.text);

describe("two messages to a chat whose process is still starting", () => {
  it("start one process, which gets both and ends the turn", async () => {
    t = await scriptedBroker();
    await coldChat();
    const release = await twoSendsDuringTheStart();
    release();
    await expect.poll(() => t.specs.length).toBe(1);
    await expect.poll(sent).toEqual(["one", "two"]);
    await t.finish("c1");
    expect(t.broker.getStatus("c1")).toBe("idle");
    expect(t.specs).toHaveLength(1);
  });

  it("wait together when the start is parked on the context budget", async () => {
    t = await scriptedBroker();
    await t.store.updateSettings((s) => ({ ...s, harness: { ...s.harness, contextLimits: { overallTokens: 1_000 } } }) as typeof s);
    await t.start({ id: "busy" });
    await coldChat();
    const release = await twoSendsDuringTheStart();
    release();
    await expect.poll(() => t.broker.getStatus("c1")).toBe("queued");
    await t.store.settingsOrNull();
    expect(t.broker.schedulerSnapshot().queued).toEqual([{ chatId: "c1", kind: "start", tier: 3 }]);
    expect(t.events.filter((e) => e.type === "notice" && /context budget/.test(e.text))).toHaveLength(1);
    expect(t.specs).toHaveLength(1);

    // Parked is not started: when the budget frees up, the start is tried again.
    await t.finish("busy");
    await expect.poll(() => t.specs.length).toBe(2);
    await expect.poll(sent).toEqual(["one", "two"]);
    await t.finish("c1");
    expect(t.specs).toHaveLength(2);
  });

  it("fail together, once, when the provider is gone, and the next message starts afresh", async () => {
    t = await scriptedBroker();
    await coldChat();
    const release = await twoSendsDuringTheStart();
    const gone = vi.spyOn(HarnessRegistry.prototype, "resolve").mockReturnValue({
      ok: false,
      unavailable: { code: PROVIDER_UNAVAILABLE, provider: "codex", reason: "not-installed", message: "Codex is gone." } as never,
    });
    release();
    await expect.poll(() => t.broker.getStatus("c1")).toBe("error");
    await expect.poll(async () => (await t.rows("c1")).map((r) => r.kind)).toEqual(["user", "user", "notice"]);
    expect(t.events.filter((e) => e.type === "error").map((e) => "code" in e && e.code)).toEqual([PROVIDER_UNAVAILABLE]);
    expect(t.specs).toHaveLength(0);

    gone.mockRestore();
    await t.broker.sendMessage("c1", "three");
    await expect.poll(() => t.specs.length).toBe(1);
    await expect.poll(sent).toEqual(["three"]);
    await t.finish("c1");
    expect(t.specs).toHaveLength(1);
  });
});

/** Something a start waits for, held until `release`. */
class Hold {
  release!: () => void;
  private readonly gate = new Promise<void>((resolve) => (this.release = resolve));
  private taken = false;
  /** Holds the first caller once the chat is starting; everyone else goes straight through. */
  readonly wait = async (): Promise<void> => {
    if (!this.taken && t.broker.getStatus("c1") === "running") await this.take();
  };
  readonly take = (): Promise<void> => {
    this.taken = true;
    return this.gate;
  };
  /** Send "one" and wait until its start is held here. */
  async start(): Promise<void> {
    await t.broker.sendMessage("c1", "one");
    await expect.poll(() => this.taken).toBe(true);
  }
}

/** Send "one" and stop at the start's first wait, its settings read. */
async function startHeldAtSettings(): Promise<() => void> {
  const read = t.store.settingsOrNull.bind(t.store);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  // Only that one read: whatever ends the session has to get on with its own.
  vi.spyOn(t.store, "settingsOrNull").mockImplementationOnce(async () => {
    await gate;
    return read();
  });
  await t.broker.sendMessage("c1", "one");
  expect([t.broker.getStatus("c1"), t.specs.length]).toEqual(["running", 0]);
  return release;
}
/** Long enough for a start that was let go to finish, had it not been called off. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

/** What a start waits for after its settings read, and how to hold it there. */
const waits: [string, (h: Hold) => Partial<SessionBrokerOptions>, ((h: Hold) => void)?][] = [
  ["the provider's login", (h) => ({ logins: { current: () => h.wait() } as never })],
  // The setup looks up the chat's mode, and is the first to do so for a chat with everything pinned.
  ["the session's setup", () => ({}), (h) => vi.spyOn(t.store, "getMode").mockImplementation(() => h.wait().then(() => null))],
  ["the chat's SSH agent", (h) => ({ sshKeys: { envFor: () => h.wait(), bind: () => ({}) } as never })],
];

describe("ending a session whose process is still starting", () => {
  it.each(waits)("calls the start off while it waits for %s", async (_what, options, after) => {
    const held = new Hold();
    t = await scriptedBroker(options(held));
    after?.(held);
    await coldChat();
    await held.start();
    await t.broker.stop("c1");
    held.release();
    await settle();
    expect(t.specs).toHaveLength(0);
    expect(t.broker.getSession("c1")).toMatchObject({ status: "done", started: false });
    // The setup copies skills into the checkout, and may only have got to that after the stop.
    await expect.poll(() => readdir(skillsTargetDir(t.repo, providerFor("codex").skillsDir)).catch(() => [])).toEqual([]);
  });

  it("calls it off while it waits for the settings, and does not park it on the context budget either", async () => {
    t = await scriptedBroker();
    await t.store.updateSettings((s) => ({ ...s, harness: { ...s.harness, contextLimits: { overallTokens: 1_000 } } }) as typeof s);
    await t.start({ id: "busy" });
    await coldChat();
    const before = t.specs.length;
    const read = vi.spyOn(t.store, "settingsOrNull");
    let release!: () => void;
    read.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return { harness: { contextLimits: { overallTokens: 1_000 } } } as never;
    });
    await t.broker.sendMessage("c1", "one");
    await t.broker.stop("c1");
    release();
    await settle();
    expect(t.specs).toHaveLength(before);
    expect(t.broker.getStatus("c1")).toBe("done");
    expect(t.broker.schedulerSnapshot().queued).toEqual([]);
  });

  it("then a new message gets the only process, and the only answer", async () => {
    t = await scriptedBroker();
    await coldChat();
    const release = await startHeldAtSettings();
    await t.broker.stop("c1");
    await t.broker.sendMessage("c1", "two");
    await expect.poll(() => t.specs.length).toBe(1);
    release();
    await settle();
    expect(t.specs).toHaveLength(1);
    expect(sent()).toEqual(["two"]);
    await t.finish("c1");
    expect(t.broker.getStatus("c1")).toBe("idle");
  });

  it("a start that was called off cannot fail the chat", async () => {
    t = await scriptedBroker();
    await coldChat();
    const held = new Hold();
    vi.spyOn(t.broker as unknown as { buildOptions: () => Promise<never> }, "buildOptions").mockImplementation(async () => {
      await held.wait();
      throw new Error("setup failed");
    });
    await held.start();
    await t.broker.stop("c1");
    held.release();
    await settle();
    expect(t.broker.getStatus("c1")).toBe("done");
    expect(t.events.filter((e) => e.type === "error")).toEqual([]);
  });

  it("a rollback calls it off too, and the next message starts one process on the fork", async () => {
    t = await scriptedBroker();
    await coldChat();
    const release = await startHeldAtSettings();
    await t.broker.fork("c1", "uuid-1");
    release();
    await settle();
    expect(t.specs).toHaveLength(0);
    await t.broker.sendMessage("c1", "two");
    await expect.poll(() => t.specs.length).toBe(1);
    expect(t.specs[0]).toMatchObject({ fork: true, forkAtId: "uuid-1" });
    await t.finish("c1");
    expect(t.specs).toHaveLength(1);
  });

  it("a rollback hands the slot to the chat waiting for it", async () => {
    t = await scriptedBroker({ maxActiveSessions: 1 });
    await coldChat();
    const release = await startHeldAtSettings();
    t.broker.create(await t.store.saveChat({
      id: "c2", projectId: "p1", title: "Next", modeId: "auto", effort: "medium", model: "m", harness: "codex",
      worktrees: [], prs: [], createdAt: 1,
    } as unknown as Chat));
    await t.broker.sendMessage("c2", "my turn");
    expect(t.broker.getStatus("c2")).toBe("queued");
    await t.broker.fork("c1", "uuid-1");
    release();
    await expect.poll(() => t.broker.getStatus("c2")).toBe("running");
    await expect.poll(() => t.specs.length).toBe(1);
    await expect.poll(sent).toEqual(["my turn"]);
  });

  it("switching account leaves no process behind on the old one", async () => {
    t = await scriptedBroker();
    await t.store.updateSettings((s) => ({
      ...s,
      subscriptions: [{ id: "one", name: "One", provider: "codex" }, { id: "two", name: "Two", provider: "codex", configDir: t.worktree }],
    }) as typeof s);
    await coldChat();
    const release = await startHeldAtSettings();
    await t.broker.setSubscription("c1", "two");
    release();
    await settle();
    expect(t.specs).toHaveLength(0);
  });

  it("switching provider leaves no process behind on the old one", async () => {
    t = await scriptedBroker();
    await coldChat();
    // The kit registers one provider; this makes it answer for a second.
    const find = HarnessRegistry.prototype.find;
    vi.spyOn(HarnessRegistry.prototype, "find").mockImplementation(function (this: HarnessRegistry, kind?: HarnessKind) {
      return find.call(this, kind === "claude" ? "codex" : kind);
    });
    const release = await startHeldAtSettings();
    await t.broker.setHarness("c1", "claude");
    release();
    await settle();
    expect(t.specs).toHaveLength(0);
    expect((await t.store.getChat("c1"))?.harness).toBe("claude");
  });

  /** What is in the checkout's skills folder, copies that are still being removed included. */
  const copied = () => readdir(skillsTargetDir(t.repo, providerFor("codex").skillsDir)).catch(() => [] as string[]);

  it.each(["before", "after"])("a start that was called off %s it copied the skills leaves none behind the one that replaced it", async (when) => {
    const held = new Hold();
    t = await scriptedBroker(when === "after" ? { sshKeys: { envFor: () => held.wait(), bind: () => ({}) } as never } : {});
    if (when === "before") vi.spyOn(t.store, "getMode").mockImplementation(() => held.wait().then(() => null));
    await coldChat();
    await held.start();
    await t.broker.stop("c1");
    await expect.poll(copied).toEqual([]);
    await t.broker.sendMessage("c1", "two");
    await expect.poll(() => t.specs.length).toBe(1);
    expect((await copied()).length).toBeGreaterThan(0);
    // Only now does the first start get to look at the checkout, or to find it was called off.
    held.release();
    await settle();
    expect((await copied()).length).toBeGreaterThan(0);
    await t.finish("c1");
    await t.broker.stop("c1");
    await expect.poll(copied).toEqual([]);
  });
});

/** Nothing put the conversation back, so the next message began a new one, in a chat that looked the same as before. */
describe("a runtime that dies by itself", () => {
  const init = { type: "init", sessionId: "s1", model: "m" } as const;
  const failed = { type: "turn-end", ok: false, subtype: "error_during_execution" } as const;
  /** Send "one" to a chat and wait until its runtime has it. The chat rests on the conversation "old" unless told otherwise. */
  async function sentOne(chat: Partial<Chat> = { sessionId: "old" }, before: () => unknown = () => {}) {
    t = await scriptedBroker();
    t.broker.resume(await t.store.saveChat({
      id: "c1", projectId: "p1", title: "Untitled", modeId: "auto", effort: "medium", model: "m", harness: "codex",
      worktrees: [], prs: [], createdAt: 1, ...chat,
    } as unknown as Chat));
    await before();
    await t.broker.sendMessage("c1", "one");
    await expect.poll(() => t.specs.length).toBe(1);
    await expect.poll(() => sent().length).toBeGreaterThan(0);
  }
  /** What the next message is started with, once the chat has settled from the death. */
  async function next() {
    await expect.poll(() => ["error", "done"].includes(t.broker.getStatus("c1")!)).toBe(true);
    await t.broker.sendMessage("c1", "two");
    await expect.poll(() => t.specs.length).toBe(2);
    await expect.poll(sent).toEqual(["two"]);
    const { resumeSessionId, fork, forkAtId } = t.specs[1]!;
    return { resumeSessionId, fork, forkAtId };
  }
  const notices = async () => (await t.rows("c1")).flatMap((r) => (r.kind === "notice" ? [r.text] : []));
  const crash = new Error("process exited with code 1");

  it.each([
    ["with an error", () => t.runtime().die(crash)],
    // Claude does this when it cannot open the conversation: a failed turn, and only then the exit.
    ["after failing the turn", () => (t.runtime().emit(failed), t.runtime().die(crash))],
    // And Goose this.
    ["after a notice and a failed turn, without a word", () => (t.runtime().emit({ type: "notice", level: "error", text: "closed" }, failed), t.runtime().die())],
    ["without a word", () => t.runtime().die()],
  ])("%s, before its conversation is open: the next message picks the conversation up", async (_how, die) => {
    await sentOne();
    die();
    expect(await next()).toMatchObject({ resumeSessionId: "old", fork: false });
    expect((await notices()).filter((text) => /has kept its conversation.*Clear context/s.test(text))).toHaveLength(1);
  });

  it("and says why before it says the conversation is kept", async () => {
    await sentOne();
    t.runtime().die(crash);
    await expect.poll(notices).toHaveLength(2);
    expect((await notices())[0]).toBe("Session error: process exited with code 1");
  });

  it("on the way to a rollback: the next message still goes to the rolled-back conversation", async () => {
    await sentOne({ sessionId: "old" }, () => t.broker.fork("c1", "uuid-1"));
    t.runtime().die(crash);
    expect(await next()).toEqual({ resumeSessionId: "old", fork: true, forkAtId: "uuid-1" });
  });

  it("while it opened a rollback that is then stopped by hand: the same", async () => {
    await sentOne({ sessionId: "old" }, () => t.broker.fork("c1", "uuid-1"));
    await t.broker.stop("c1");
    expect(await next()).toEqual({ resumeSessionId: "old", fork: true, forkAtId: "uuid-1" });
    expect(await notices()).toEqual([]);
  });

  it.each([["with an error", crash], ["without a word", undefined]])("%s, after its conversation was open: the same, for the one it had open", async (_how, err) => {
    await sentOne();
    t.runtime().emit(init);
    await expect.poll(async () => (await t.store.getChat("c1"))!.sessionId).toBe("s1");
    t.runtime().die(err);
    expect(await next()).toMatchObject({ resumeSessionId: "s1", fork: false });
    expect((await notices()).filter((text) => /conversation/.test(text))).toEqual([]);
  });

  it("because the conversation no longer exists: says so, and the next message starts a new one", async () => {
    await sentOne({ sessionId: "old", costBaselineUsd: 3 });
    t.runtime().emit(failed);
    t.runtime().die(runtimeDeath("No conversation found with session ID: old", /No conversation found/));
    expect(await next()).toMatchObject({ resumeSessionId: undefined, fork: false });
    const told = await notices();
    expect(told).toHaveLength(2);
    expect(told[1]).toMatch(/no longer exists.*next message starts a new one/s);
    const saved = (await t.store.getChat("c1"))!;
    expect([saved.sessionId, saved.costBaselineUsd]).toEqual([undefined, undefined]);
  });

  it("with no conversation to lose: only the error is reported", async () => {
    await sentOne({});
    t.runtime().die(crash);
    expect(await next()).toMatchObject({ resumeSessionId: undefined });
    expect(await notices()).toEqual(["Session error: process exited with code 1"]);
  });

  it("does not bring back a conversation that was cleared while it was being opened, when the next start fails", async () => {
    await sentOne();
    // Codex: the clear ends the runtime at once.
    t.broker.clearContext("c1");
    vi.spyOn(t.broker as unknown as { buildOptions: () => Promise<never> }, "buildOptions").mockRejectedValueOnce(new Error("setup failed"));
    await t.broker.sendMessage("c1", "lost");
    await expect.poll(() => t.broker.getStatus("c1")).toBe("error");
    await t.broker.sendMessage("c1", "two");
    await expect.poll(() => t.specs.length).toBe(2);
    expect(t.specs[1]!.resumeSessionId).toBeUndefined();
  });

  it("nor one that was cleared under a pause, when the session is ended", async () => {
    t = await scriptedBroker({ capabilities: { controlTurns: true } });
    t.broker.resume(await t.store.saveChat({
      id: "c1", projectId: "p1", title: "Untitled", modeId: "auto", effort: "medium", model: "m", harness: "codex",
      sessionId: "old", worktrees: [], prs: [], createdAt: 1,
    } as unknown as Chat));
    await t.broker.sendMessage("c1", "one");
    await expect.poll(() => t.specs.length).toBe(1);
    await t.broker.pauseAll(async () => {
      t.broker.clearContext("c1");
      await t.broker.stop("c1");
    });
    expect(t.broker.getSession("c1")!.sessionId).toBeUndefined();
    t.broker.resumeAll();
    await t.broker.sendMessage("c1", "two");
    await expect.poll(() => t.specs.length).toBe(2);
    expect(t.specs[1]!.resumeSessionId).toBeUndefined();
  });

  describe("with a cleared context handed to it", () => {
    const id = async () => (await t.store.getChat("c1"))!.sessionId;
    /** Claude and Goose take a clear as a turn of its own. Their runtime has "s1" open and is answering "one". */
    async function answering(): Promise<void> {
      t = await scriptedBroker({ capabilities: { controlTurns: true } });
      t.broker.resume(await t.store.saveChat({
        id: "c1", projectId: "p1", title: "Untitled", modeId: "auto", effort: "medium", model: "m", harness: "codex",
        sessionId: "s1", worktrees: [], prs: [], createdAt: 1,
      } as unknown as Chat));
      await t.broker.sendMessage("c1", "one");
      await expect.poll(() => t.specs.length).toBe(1);
      t.runtime().emit(init);
      await expect.poll(async () => (await t.rows("c1")).some((r) => r.kind === "system")).toBe(true);
    }
    async function clear(): Promise<void> {
      t.broker.clearContext("c1");
      await expect.poll(sent).toContain("/clear");
    }

    it("that it had not got to, behind an answer: the next message starts a new conversation", async () => {
      await answering();
      await clear();
      t.runtime().die(crash);
      expect(await next()).toMatchObject({ resumeSessionId: undefined });
      await expect.poll(id).toBeUndefined();

      // That clear is done with: the new conversation outlives a crash like any other.
      t.runtime().emit({ ...init, sessionId: "s2" });
      await expect.poll(id).toBe("s2");
      t.runtime().die(crash);
      await expect.poll(() => t.broker.getStatus("c1")).toBe("error");
      await t.broker.sendMessage("c1", "three");
      await expect.poll(() => t.specs.length).toBe(3);
      expect(t.specs[2]!.resumeSessionId).toBe("s2");
    });

    it("that it had not finished, on a chat at rest: the same", async () => {
      await answering();
      await t.finish("c1");
      await clear();
      t.runtime().die(crash);
      expect(await next()).toMatchObject({ resumeSessionId: undefined });
    });

    it("that it had not finished, just after opening the conversation: the same", async () => {
      t = await scriptedBroker({ capabilities: { controlTurns: true } });
      t.broker.resume(await t.store.saveChat({
        id: "c1", projectId: "p1", title: "Untitled", modeId: "auto", effort: "medium", model: "m", harness: "codex",
        sessionId: "s1", worktrees: [], prs: [], createdAt: 1,
      } as unknown as Chat));
      await clear();
      t.runtime().emit(init);
      await expect.poll(async () => (await t.rows("c1")).some((r) => r.kind === "system")).toBe(true);
      t.runtime().die(crash);
      expect(await next()).toMatchObject({ resumeSessionId: undefined });
    });

    // Claude moves to a new conversation, and says so within the clear's own turn. Goose empties the one it has.
    it.each([["Claude", "s2", [{ ...init, sessionId: "s2" }]], ["Goose", "s1", []]] as const)("that it had carried out (%s): the next message goes on from there", async (_who, now, events) => {
      await answering();
      await t.finish("c1");
      await clear();
      await t.finish("c1", ...events);
      t.runtime().die(crash);
      expect(await next()).toMatchObject({ resumeSessionId: now });
    });
  });

  // The way out when a conversation can never be opened again: without it every message would fail.
  it("before it ran a cleared context: the next message starts a new conversation", async () => {
    await sentOne();
    t.runtime().die(crash);
    await expect.poll(() => t.broker.getStatus("c1")).toBe("error");
    t.broker.clearContext("c1");
    await expect.poll(() => t.specs.length).toBe(2);
    await expect.poll(sent).toEqual(["/clear"]);
    t.runtime().die(crash);
    await expect.poll(() => t.broker.getStatus("c1")).toBe("error");
    await expect.poll(async () => (await t.store.getChat("c1"))!.sessionId).toBeUndefined();
    await t.broker.sendMessage("c1", "two");
    await expect.poll(() => t.specs.length).toBe(3);
    expect(t.specs[2]!.resumeSessionId).toBeUndefined();
  });
});

/** The transcript has said "Cleared the model's context" by then, so the next message must not resume what it had. */
describe("Clear context on a chat whose session ends before the runtime has got to it", () => {
  /** A chat that rests on the conversation "old", cleared, with the start that does it held at its first wait. */
  async function clearing(before: () => unknown = () => {}, clear = true): Promise<() => void> {
    t = await scriptedBroker({ capabilities: { controlTurns: true } });
    await t.store.updateSettings((s) => ({
      ...s,
      subscriptions: [{ id: "one", name: "One", provider: "codex" }, { id: "two", name: "Two", provider: "codex", configDir: t.worktree }],
    }) as typeof s);
    t.broker.resume(await t.store.saveChat({
      id: "c1", projectId: "p1", title: "Untitled", modeId: "auto", effort: "medium", model: "m", harness: "codex",
      sessionId: "old", costBaselineUsd: 3, worktrees: [], prs: [], createdAt: 1,
    } as unknown as Chat));
    const read = t.store.settingsOrNull.bind(t.store);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(t.store, "settingsOrNull").mockImplementationOnce(async () => {
      await gate;
      return read();
    });
    await before();
    if (clear) t.broker.clearContext("c1");
    expect(t.broker.getStatus("c1")).toBe("running");
    return release;
  }
  async function resumed(): Promise<string | undefined> {
    await t.broker.sendMessage("c1", "next");
    await expect.poll(() => t.specs.length).toBe(1);
    return t.specs[0]!.resumeSessionId;
  }
  const saved = async () => {
    const chat = (await t.store.getChat("c1"))!;
    return [chat.sessionId, chat.costBaselineUsd];
  };

  it("ended by hand", async () => {
    const release = await clearing();
    await t.broker.stop("c1");
    release();
    await settle();
    expect(await resumed()).toBeUndefined();
    expect(await saved()).toEqual([undefined, undefined]);
  });

  it("with a message sent before it still waiting too", async () => {
    const release = await clearing(() => t.broker.sendMessage("c1", "one"));
    await t.broker.stop("c1");
    release();
    await settle();
    expect(await resumed()).toBeUndefined();
  });

  it.each([true, false])("by a switch to another account (which can carry the conversation over: %s)", async (carries) => {
    const release = await clearing();
    const find = HarnessRegistry.prototype.find;
    vi.spyOn(HarnessRegistry.prototype, "find").mockImplementation(function (this: HarnessRegistry, kind) {
      const harness = find.call(this, kind);
      return harness && { ...harness, transferSession: async () => carries };
    });
    await t.broker.setSubscription("c1", "two");
    release();
    await settle();
    // Nor is it handed over as text, which is what a conversation that cannot be carried gets.
    expect(await t.store.getChat("c1")).toMatchObject({ subscriptionId: "two" });
    expect((await t.store.getChat("c1"))!.harnessHandoff).toBeUndefined();
    expect(await resumed()).toBeUndefined();
    expect((await saved())[0]).toBeUndefined();
  });

  it("by Dispatch shutting down", async () => {
    const release = await clearing();
    const patch = t.store.patchChat.bind(t.store);
    vi.spyOn(t.store, "patchChat").mockImplementation(async (id, change) => {
      if ("costBaselineUsd" in change) await settle(); // A slow disk: a shutdown that does not wait exits before it.
      return patch(id, change);
    });
    await t.broker.dispose();
    release();
    expect(await saved()).toEqual([undefined, undefined]);
  });

  it("because the provider is gone", async () => {
    const release = await clearing();
    const gone = vi.spyOn(HarnessRegistry.prototype, "resolve").mockReturnValue({
      ok: false,
      unavailable: { code: PROVIDER_UNAVAILABLE, provider: "codex", reason: "not-installed", message: "Codex is gone." } as never,
    });
    release();
    await expect.poll(() => t.broker.getStatus("c1")).toBe("error");
    gone.mockRestore();
    expect(await resumed()).toBeUndefined();
  });

  it("while the runtime was opening its conversation", async () => {
    const release = await clearing();
    release();
    await expect.poll(() => t.specs.length).toBe(1);
    await expect.poll(sent).toEqual(["/clear"]);
    await t.broker.stop("c1");
    await t.broker.sendMessage("c1", "next");
    await expect.poll(() => t.specs.length).toBe(2);
    expect(t.specs[1]!.resumeSessionId).toBeUndefined();
  });

  /** The chat has already failed, or ended, by the time its session is stopped. */
  const failures: [string, () => Promise<void>][] = [
    ["the start failed", async () => {
      vi.spyOn(t.broker as unknown as { buildOptions: () => Promise<never> }, "buildOptions").mockRejectedValueOnce(new Error("setup failed"));
    }],
    ["the runtime ended while it was opening its conversation", async () => {
      await expect.poll(() => t.specs.length).toBe(1);
      await expect.poll(sent).toEqual(["/clear"]);
      await t.runtime().dispose();
    }],
  ];
  const ends: [string, () => Promise<void>][] = [
    ["ended by hand", () => t.broker.stop("c1")],
    ["a switch to another account", async () => {
      const find = HarnessRegistry.prototype.find;
      vi.spyOn(HarnessRegistry.prototype, "find").mockImplementation(function (this: HarnessRegistry, kind) {
        const harness = find.call(this, kind);
        return harness && { ...harness, transferSession: async () => true };
      });
      await t.broker.setSubscription("c1", "two");
    }],
    ["Dispatch shutting down", () => t.broker.dispose()],
  ];
  it.each(failures.flatMap(([why, fail]) => ends.map(([how, end]) => [why, how, fail, end] as const)))("after %s, by %s", async (_why, how, fail, end) => {
    const release = await clearing();
    const failing = fail();
    release();
    await failing;
    await expect.poll(() => ["error", "done"].includes(t.broker.getStatus("c1")!)).toBe(true);
    const before = t.specs.length;
    await end();
    // Nothing polls after a shutdown: it has to be saved by the time that is over.
    if (how === "Dispatch shutting down") return expect(await saved()).toEqual([undefined, undefined]);
    await expect.poll(async () => (await saved())[0]).toBeUndefined();
    await t.broker.sendMessage("c1", "next");
    await expect.poll(() => t.specs.length).toBe(before + 1);
    expect(t.specs.at(-1)!.resumeSessionId).toBeUndefined();
    await expect.poll(sent).toEqual(["next"]);
  });

  it("changes nothing for a message a failed start left waiting, when there is no clear", async () => {
    const release = await clearing(() => t.broker.sendMessage("c1", "one"), false);
    vi.spyOn(t.broker as unknown as { buildOptions: () => Promise<never> }, "buildOptions").mockRejectedValueOnce(new Error("setup failed"));
    release();
    await expect.poll(() => t.broker.getStatus("c1")).toBe("error");
    await t.broker.stop("c1");
    expect(await resumed()).toBe("old");
    await expect.poll(sent).toEqual(["one", "next"]);
  });

  it("is kept by a start that fails, and runs before the next message", async () => {
    const release = await clearing();
    vi.spyOn(t.broker as unknown as { buildOptions: () => Promise<never> }, "buildOptions").mockRejectedValueOnce(new Error("setup failed"));
    release();
    await expect.poll(() => t.broker.getStatus("c1")).toBe("error");
    expect(await resumed()).toBe("old");
    await expect.poll(sent).toEqual(["/clear", "next"]);
  });

  it.each(["starting", "opening its conversation"])("is kept, not dropped, by a pause that ends the processes of a chat still %s", async (phase) => {
    const release = await clearing(() => t.broker.sendMessage("c1", "one"));
    if (phase !== "starting") {
      release();
      await expect.poll(() => t.specs.length).toBe(1);
    }
    const before = t.specs.length;
    await t.broker.pauseAll();
    await t.broker.stopKeepingQueued("c1");
    release();
    await settle();
    expect(t.broker.getStatus("c1")).toBe("queued");
    expect(await saved()).toEqual(["old", 3]);
    t.broker.resumeAll(["c1"]);
    await expect.poll(() => t.specs.length).toBe(before + 1);
    // "one" was sent to the conversation as it was, and the clear comes after it.
    expect(t.specs.at(-1)!.resumeSessionId).toBe("old");
    await expect.poll(sent).toEqual(["one", "/clear"]);
  });
});

describe("Stop while the chat's process is still starting", () => {
  /** A start's first wait comes before `running` is published, so this holds the one read outright. */
  const settings: (typeof waits)[number] = ["its settings", () => ({}), (h) => {
    const read = t.store.settingsOrNull.bind(t.store);
    vi.spyOn(t.store, "settingsOrNull").mockImplementationOnce(() => h.take().then(read));
  }];
  const turnRows = async (chatId: string) =>
    (await t.rows(chatId)).map((r) => [r.kind, r.turn, "subtype" in r ? r.subtype : undefined, "isError" in r ? r.isError : undefined]);
  /** What the person is told: the notice, the status dot, the attention list. */
  const shown = (chatId: string, from: number): unknown[][] =>
    t.events.slice(from).flatMap((e): unknown[][] => {
      if (e.type === "notice" && e.chatId === chatId) return [[e.type, e.level, e.text]];
      if (e.type === "chat-status" && e.chatId === chatId) return [[e.type, e.status, e.queued]];
      if (e.type === "attention-add" && e.item.chatId === chatId) return [[e.type, e.item.kind, e.item.summary]];
      return e.type === "error" ? [[e.type, e.message]] : [];
    });
  async function heldAt([, options, after]: (typeof waits)[number], over: Partial<SessionBrokerOptions> = {}): Promise<Hold> {
    const held = new Hold();
    t = await scriptedBroker({ ...options(held), ...over });
    after?.(held);
    await coldChat();
    await held.start();
    return held;
  }
  async function secondChat(): Promise<void> {
    t.broker.create(await t.store.saveChat({
      id: "c2", projectId: "p1", title: "Next", modeId: "auto", effort: "medium", model: "m", harness: "codex",
      worktrees: [], prs: [], createdAt: 1,
    } as unknown as Chat));
  }

  it.each([settings, ...waits])("ends the turn while it waits for %s, and the message is never answered", async (...wait) => {
    const held = await heldAt(wait);
    expect(await t.broker.interrupt("c1")).toBe(true);
    expect(t.broker.getSession("c1")).toMatchObject({ status: "idle", started: false });
    held.release();
    await settle();
    expect(t.specs).toHaveLength(0);
    expect(t.broker.getStatus("c1")).toBe("idle");
    expect(await turnRows("c1")).toEqual([["user", 0, undefined, undefined], ["result", 0, "interrupted", false]]);
    await expect.poll(() => readdir(skillsTargetDir(t.repo, providerFor("codex").skillsDir)).catch(() => [])).toEqual([]);

    // Nothing is left over: a second Stop has nothing to stop, and the next message is a turn like any other.
    expect(await t.broker.interrupt("c1")).toBe(false);
    await t.broker.sendMessage("c1", "two");
    await expect.poll(() => t.specs.length).toBe(1);
    await expect.poll(sent).toEqual(["two"]);
    await t.finish("c1");
    expect((await turnRows("c1")).slice(2)).toEqual([["user", 1, undefined, undefined], ["result", 1, "success", false]]);
    expect(t.specs).toHaveLength(1);
  });

  it("looks to the person like stopping a turn that has a process", async () => {
    const held = await heldAt(settings);
    let from = t.events.length;
    await t.broker.interrupt("c1");
    const starting = shown("c1", from);
    held.release();
    await settle();

    await t.start({ id: "c2" });
    t.runtime().emit({ type: "init", sessionId: "s2", model: "m" });
    await expect.poll(async () => (await t.rows("c2")).map((r) => r.kind)).toContain("system");
    from = t.events.length;
    await t.broker.interrupt("c2");
    await t.finish("c2", { type: "turn-end", ok: false, subtype: "interrupted" });
    expect(starting).toEqual(shown("c2", from));
    expect(starting).toContainEqual(["notice", "info", "Interrupted."]);
    expect(await turnRows("c1")).toEqual((await turnRows("c2")).filter(([kind]) => kind !== "system"));
  });

  it("hands the slot to the chat waiting for it", async () => {
    const held = await heldAt(settings, { maxActiveSessions: 1 });
    await secondChat();
    await t.broker.sendMessage("c2", "my turn");
    expect(t.broker.getStatus("c2")).toBe("queued");
    await t.broker.interrupt("c1");
    await expect.poll(() => t.broker.getStatus("c2")).toBe("running");
    held.release();
    await expect.poll(() => t.specs.length).toBe(1);
    await settle();
    expect(t.specs).toHaveLength(1);
    expect(sent()).toEqual(["my turn"]);
  });

  it("drops every message that had joined the start, and sends the one queued for after the turn", async () => {
    const held = await heldAt(settings);
    await t.broker.sendMessage("c1", "steer");
    await t.broker.sendMessage("c1", "after", { sendMode: "queue" });
    await t.broker.interrupt("c1");
    await expect.poll(() => t.specs.length).toBe(1);
    held.release();
    await settle();
    expect(t.specs).toHaveLength(1);
    expect(sent()).toEqual(["after"]);
    await t.finish("c1");
    expect(t.broker.getStatus("c1")).toBe("idle");
  });

  /** A chat that has talked before, whose process is gone: what a restart or the idle sweep leaves. */
  async function heldResuming(send: () => unknown): Promise<Hold> {
    const held = new Hold();
    t = await scriptedBroker();
    settings[2]!(held);
    t.broker.resume(await t.store.saveChat({
      id: "c1", projectId: "p1", title: "Untitled", modeId: "auto", effort: "medium", model: "m", harness: "codex",
      sessionId: "old", costBaselineUsd: 3, worktrees: [], prs: [], createdAt: 1,
    } as unknown as Chat));
    await send();
    await expect.poll(() => t.broker.getStatus("c1")).toBe("running");
    return held;
  }
  async function nextSpec() {
    await t.broker.sendMessage("c1", "two");
    await expect.poll(() => t.specs.length).toBe(1);
    await expect.poll(sent).toEqual(["two"]);
    return t.specs[0]!;
  }

  it("leaves the conversation to be resumed by the next message", async () => {
    const held = await heldResuming(() => t.broker.sendMessage("c1", "one"));
    await t.broker.interrupt("c1");
    held.release();
    expect((await nextSpec()).resumeSessionId).toBe("old");
  });

  it("does not undo a cleared context, which the transcript has already announced", async () => {
    const held = await heldResuming(async () => {
      await t.broker.fork("c1", "uuid-1");
      t.broker.clearContext("c1");
    });
    await t.broker.interrupt("c1");
    expect(t.broker.getSession("c1")!.sessionId).toBeUndefined();
    held.release();
    await settle();
    expect((await t.rows("c1")).map((r) => ("text" in r ? r.text : r.kind))).toEqual(["Cleared the model's context (transcript kept).", "result"]);
    const spec = await nextSpec();
    expect([spec.resumeSessionId, spec.fork]).toEqual([undefined, false]);
    const saved = (await t.store.getChat("c1"))!;
    expect([saved.sessionId, saved.costBaselineUsd]).toEqual([undefined, undefined]);
  });

  it("leaves no skill folders behind when the next start overlaps the one it called off", async () => {
    const copied = () => readdir(skillsTargetDir(t.repo, providerFor("codex").skillsDir)).catch(() => [] as string[]);
    // Held after the copy, so the next start finds every folder in place and makes none.
    const held = await heldAt(waits[2]!);
    expect((await copied()).length).toBeGreaterThan(0);
    await t.broker.interrupt("c1");
    await t.broker.sendMessage("c1", "two");
    await expect.poll(() => t.specs.length).toBe(1);
    held.release();
    await settle();
    expect((await copied()).length).toBeGreaterThan(0);
    await t.finish("c1");
    await t.broker.stop("c1");
    await expect.poll(copied).toEqual([]);
  });

  it("leaves the next start its skills, while the one it called off is still listing its own", async () => {
    const ready = new Hold();
    let listed = 0;
    const authored = {
      buildInjection: async () => "",
      // Called as a start sets out to copy the skills. The second is the start that was called off.
      appSkills: () => {
        if (++listed === 2) ready.release();
        return bundledSkills();
      },
    };
    const held = await heldAt(waits[1]!, { authored: authored as never, sshKeys: { envFor: () => ready.wait(), bind: () => ({}) } as never });
    await t.broker.interrupt("c1");
    await t.broker.sendMessage("c1", "two");
    await expect.poll(() => listed).toBe(1);
    await settle();
    expect(t.specs).toHaveLength(0);
    held.release();
    await expect.poll(() => t.specs.length).toBe(1);
    expect(listed).toBe(2);
    expect(t.specs[0]!.skills.map((s) => s.name)).toEqual(bundledSkills().map((s) => s.name));
  });

  it("takes back the credentials the start had already been given", async () => {
    const revoked: string[] = [];
    const held = await heldAt(waits[2]!, {
      managerMcp: {
        mint: () => ({ token: "t", tokenEnvVar: "T", urlFor: (name: string) => name, revoke: () => revoked.push("t") }),
      } as never,
    });
    await t.broker.interrupt("c1");
    expect(revoked).toEqual(["t"]);
    held.release();
    await settle();
    expect(t.specs).toHaveLength(0);
  });

  it("a pause holds the message instead, and resuming sends it", async () => {
    const held = await heldAt(settings);
    expect((await t.broker.pauseAll()).interrupted).toEqual(["c1"]);
    held.release();
    await settle();
    expect(t.specs).toHaveLength(0);
    expect(t.broker.getStatus("c1")).toBe("queued");
    expect(t.broker.interruptionSnapshot()).toMatchObject([{ chatId: "c1", pending: [{ text: "one" }] }]);
    t.broker.resumeAll(["c1"]);
    await expect.poll(() => t.specs.length).toBe(1);
    await expect.poll(sent).toEqual(["one"]);
    await t.finish("c1");
    expect(t.specs).toHaveLength(1);
  });

  it("a message that cuts in is not a Stop: the one before it is still delivered", async () => {
    const held = await heldAt(settings);
    await t.broker.sendMessage("c1", "two", { sendMode: "interrupt" });
    held.release();
    await expect.poll(() => t.specs.length).toBe(1);
    await expect.poll(sent).toEqual(["one"]);
    t.runtime().emit({ type: "turn-end", ok: true, subtype: "success" });
    await expect.poll(sent).toEqual(["one", "two"]);
    await t.finish("c1");
    expect(t.specs).toHaveLength(1);
  });

  it("leaves no clock running and no restart owed", async () => {
    const held = await heldAt(settings);
    vi.spyOn(t.store, "getMode").mockResolvedValue({ id: "strict", permissionMode: "default", disallowedTools: ["Bash"] } as never);
    await t.broker.setMode("c1", "strict");
    await t.broker.interrupt("c1");
    const { activity } = (t.broker as unknown as { sessions: Map<string, LiveSession> }).sessions.get("c1")!;
    expect(activity.occupied).toBe(false);
    held.release();
    await settle();
    // Owed by the start that was called off. The next one is built with the new tool list, and has nothing to restart for.
    await t.broker.sendMessage("c1", "two");
    await expect.poll(() => t.specs.length).toBe(1);
    await t.finish("c1");
    await settle();
    expect(t.broker.getSession("c1")).toMatchObject({ status: "idle", started: true });
  });

  it("does nothing for a chat parked on the context budget, which is queued and not starting", async () => {
    t = await scriptedBroker();
    await t.store.updateSettings((s) => ({ ...s, harness: { ...s.harness, contextLimits: { overallTokens: 1_000 } } }) as typeof s);
    await t.start({ id: "busy" });
    await coldChat();
    await t.broker.sendMessage("c1", "one");
    await expect.poll(() => t.broker.getStatus("c1")).toBe("queued");
    expect(await t.broker.interrupt("c1")).toBe(false);
    expect(t.broker.getStatus("c1")).toBe("queued");
  });
});

/**
 * A runtime takes a while to open its conversation, and says `init` when it has. A Codex or Goose adapter had nothing to
 * interrupt until then: Stop said "Interrupted." and the message was answered all the same.
 */
describe("Stop while the runtime is still opening its conversation", () => {
  const init = { type: "init", sessionId: "s1", model: "m" } as const;
  /** Send "one" and stop at a runtime that has it and has not opened yet. */
  async function opening(chat: Partial<Chat> = {}, send: () => unknown = () => t.broker.sendMessage("c1", "one")) {
    t = await scriptedBroker();
    t.broker.resume(await t.store.saveChat({
      id: "c1", projectId: "p1", title: "Untitled", modeId: "auto", effort: "medium", model: "m", harness: "codex",
      worktrees: [], prs: [], createdAt: 1, ...chat,
    } as unknown as Chat));
    await send();
    await expect.poll(() => t.specs.length).toBe(1);
    await expect.poll(() => sent().length).toBeGreaterThan(0);
    const runtime = t.runtime();
    return { runtime, disposed: vi.spyOn(runtime, "dispose"), interrupted: vi.spyOn(runtime, "interrupt") };
  }
  const kinds = async () => (await t.rows("c1")).map((r) => ("subtype" in r ? r.subtype : r.kind));
  const skillsDir = () => skillsTargetDir(t.repo, providerFor("codex").skillsDir);
  const skills = async () => (await readdir(skillsDir()).catch(() => [] as string[])).sort();
  async function nextSpec(text: string) {
    await t.broker.sendMessage("c1", text);
    await expect.poll(() => t.specs.length).toBe(2);
    await expect.poll(sent).toEqual([text]);
    return t.specs[1]!;
  }

  it("ends the runtime and the turn, and nothing it says afterwards counts", async () => {
    const { runtime, disposed, interrupted } = await opening();
    expect(await skills()).not.toEqual([]);
    expect(await t.broker.interrupt("c1")).toBe(true);
    expect(disposed).toHaveBeenCalled();
    expect(interrupted).not.toHaveBeenCalled();
    expect(t.specs[0]!.abortSignal!.aborted).toBe(true);
    await expect.poll(skills).toEqual([]);
    expect(t.broker.getSession("c1")).toMatchObject({ status: "idle", started: false });
    runtime.emit(init, { type: "assistant", id: "a1", text: "answer" } as never);
    await settle();
    expect(await kinds()).toEqual(["user", "interrupted"]);
    expect(t.events.filter((e) => e.type === "notice").map((e) => "text" in e && e.text)).toEqual(["Interrupted."]);
    await nextSpec("two");
    await t.finish("c1", init);
    expect(await kinds()).toEqual(["user", "interrupted", "user", "init", "success"]);
  });

  // Goose reports its context size while it reloads a conversation, which is before it has opened it.
  it("still counts as opening when all the runtime has reported is a context size", async () => {
    const { runtime, disposed } = await opening();
    runtime.emit({ type: "usage", contextTokens: 5 } as never);
    await settle();
    await t.broker.interrupt("c1");
    expect(disposed).toHaveBeenCalled();
  });

  it("leaves a turn whose conversation is open to the runtime, process and all", async () => {
    const { runtime, disposed, interrupted } = await opening();
    runtime.emit(init);
    await expect.poll(kinds).toContain("init");
    await t.broker.interrupt("c1");
    expect(interrupted).toHaveBeenCalled();
    await t.finish("c1", { type: "turn-end", ok: false, subtype: "interrupted" });
    expect(disposed).not.toHaveBeenCalled();
    expect(t.broker.getSession("c1")).toMatchObject({ status: "idle", started: true });
  });

  it("picks up the same conversation, or the same rollback, with the next message", async () => {
    await opening({ sessionId: "old" }, async () => {
      await t.broker.fork("c1", "uuid-1");
      await t.broker.sendMessage("c1", "one");
    });
    await t.broker.interrupt("c1");
    expect(await nextSpec("two")).toMatchObject({ resumeSessionId: "old", fork: true, forkAtId: "uuid-1" });

    // Once it has opened, the rollback is done with.
    await t.finish("c1", init);
    await t.broker.stop("c1");
    await t.broker.sendMessage("c1", "three");
    await expect.poll(() => t.specs.length).toBe(3);
    expect(t.specs[2]!.resumeSessionId).toBe("s1");
    expect(t.specs[2]!.fork).toBeFalsy();
  });

  it("does not undo a cleared context", async () => {
    await opening({ sessionId: "old" }, () => t.broker.clearContext("c1"));
    await t.broker.interrupt("c1");
    expect((await nextSpec("two")).resumeSessionId).toBeUndefined();
    expect((await t.store.getChat("c1"))!.sessionId).toBeUndefined();
  });

  it("a pause holds everything the runtime had been given, and resuming sends it", async () => {
    const { disposed } = await opening();
    await t.broker.sendMessage("c1", "two");
    expect(sent()).toEqual(["one", "two"]);
    await t.broker.pauseAll();
    expect(disposed).toHaveBeenCalled();
    expect(t.broker.getStatus("c1")).toBe("queued");
    t.broker.resumeAll(["c1"]);
    await expect.poll(() => t.specs.length).toBe(2);
    await expect.poll(sent).toEqual(["one", "two"]);
  });

  it("a pause leaves no skill folders behind, also with a message queued for after the turn", async () => {
    await opening();
    await t.broker.sendMessage("c1", "after", { sendMode: "queue" });
    await t.broker.pauseAll();
    await expect.poll(skills).toEqual([]);
  });

  it("a message that cuts in waits for the turn, as it does during a start", async () => {
    const { runtime, disposed, interrupted } = await opening();
    await t.broker.sendMessage("c1", "two", { sendMode: "interrupt" });
    expect([disposed.mock.calls.length, interrupted.mock.calls.length]).toEqual([0, 0]);
    runtime.emit(init, { type: "turn-end", ok: true, subtype: "success" });
    await expect.poll(sent).toEqual(["one", "two"]);
  });

  it("leaves its skills to the start that follows at once, which removes them when it ends", async () => {
    await opening();
    const before = await skills();
    // Removed and copied again, the folders could go from under the start that had just found them there.
    const kept = join(skillsDir(), before[0]!, "kept");
    await writeFile(kept, "");
    await t.broker.sendMessage("c1", "after", { sendMode: "queue" });
    await t.broker.interrupt("c1");
    await expect.poll(() => t.specs.length).toBe(2);
    await settle();
    expect(await skills()).toEqual(before);
    await access(kept);
    await t.finish("c1", init);
    await t.broker.stop("c1");
    await expect.poll(skills).toEqual([]);
  });
});
