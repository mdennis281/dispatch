/**
 * What can happen while a chat's process is still being started. A second message joins that start and never makes
 * another; ending the session calls the start off, whatever it was waiting for.
 */
import { readdir } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_UNAVAILABLE, providerFor, type Chat, type HarnessKind } from "@dispatch/shared";
import { HarnessRegistry } from "../../harness/index.js";
import { skillsTargetDir } from "../skill-materializer.js";
import type { SessionBrokerOptions } from "./options.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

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
    if (this.taken || t.broker.getStatus("c1") !== "running") return;
    this.taken = true;
    await this.gate;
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

describe("ending a session whose process is still starting", () => {
  const waits: [string, (h: Hold) => Partial<SessionBrokerOptions>, ((h: Hold) => void)?][] = [
    ["the provider's login", (h) => ({ logins: { current: () => h.wait() } as never })],
    // The setup looks up the chat's mode, and is the first to do so for a chat with everything pinned.
    ["the session's setup", () => ({}), (h) => vi.spyOn(t.store, "getMode").mockImplementation(() => h.wait().then(() => null))],
    ["the chat's SSH agent", (h) => ({ sshKeys: { envFor: () => h.wait(), bind: () => ({}) } as never })],
  ];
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
