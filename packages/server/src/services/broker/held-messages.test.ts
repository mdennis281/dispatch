/** Messages a chat could not start on yet, across restarts that do and do not run a shutdown. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Chat } from "@dispatch/shared";
import { PauseService } from "../pause.js";
import { RestartResumeService } from "../restart-resume.js";
import { recoverInterruptedChatStatuses } from "../wiring/lifecycle.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

vi.setConfig({ expect: { poll: { timeout: 10_000 } } });

const open: ScriptedBroker[] = [];
afterEach(async () => {
  for (const t of open.splice(0).reverse()) await t.dispose();
});

let ids = 0;
const DAY = 24 * 60 * 60_000;
const init = { type: "init", sessionId: "s1", model: "m" } as const;
const record = (t: ScriptedBroker, id = "c1") => t.store.getChat(id);
const userRows = async (t: ScriptedBroker, id = "c1") =>
  (await t.rows(id)).flatMap((r) => (r.kind === "user" ? [r.text] : []));
const notices = async (t: ScriptedBroker, id = "c1") =>
  (await t.rows(id)).flatMap((r) => (r.kind === "notice" ? [r.text] : []));

interface Server extends ScriptedBroker {
  pause: PauseService;
  restart: RestartResumeService;
  bootPass(): Promise<void>;
}

/** A server over `from`'s store, or a fresh one. Booted as `services.start()` does, up to the boot pass. */
async function server(from?: ScriptedBroker, now: () => number = Date.now, cap = 6): Promise<Server> {
  const t = await scriptedBroker({
    maxActiveSessions: cap,
    // The real clock: a boot drops a record that is a day old.
    deps: { stopTimeoutMs: 5, genId: () => `row-${++ids}`, now: Date.now },
    ...(from ? { store: from.store } : {}),
  });
  open.push(t);
  const store = from?.store ?? t.store;
  const ensure = async (id: string) => {
    if (!t.broker.has(id)) t.broker.resume((await store.getChat(id))!);
  };
  const pause = new PauseService({
    broker: t.broker,
    file: store.pauseFile(),
    chatsWithProcesses: async () => [],
    killChat: async () => {},
    send: async (id, text, opts) => {
      await ensure(id);
      await t.broker.sendMessage(id, text, opts);
    },
  });
  let fire = () => {};
  const restart = new RestartResumeService({
    store,
    bus: t.bus,
    send: async (id, text, opts) => {
      await ensure(id);
      await t.broker.sendMessage(id, text, opts ?? {});
    },
    requeue: async (id, held) => {
      await ensure(id);
      t.broker.requeue(id, held);
    },
    isPaused: (c) => t.broker.isPaused({ chatId: c.id, projectId: c.projectId }),
    interrupt: async () => {},
    deps: { now, setTimer: (fn) => void (fire = fn), clearTimer: () => {}, readSha: () => undefined },
  });
  await pause.restore();
  await restart.prime();
  await recoverInterruptedChatStatuses(store, (c) => t.broker.cutOffByPause(c));
  return {
    ...t,
    store,
    rows: (id) => store.readMessages(id),
    pause,
    restart,
    bootPass: async () => {
      restart.restore();
      fire();
      await restart.drain();
    },
  };
}

const chat = (id = "c1"): Chat => ({
  id, projectId: "p1", title: id, harness: "codex", sessionId: "s1", worktrees: [], prs: [], createdAt: 1,
});

/** A paused server with `texts` held for a chat, all of it on disk. */
async function holding(...texts: string[]): Promise<Server> {
  const t = await server();
  await t.store.saveChat(chat());
  t.broker.create(chat());
  await t.pause.pauseProject("p1");
  for (const text of texts) await t.broker.sendMessage("c1", text);
  await expect.poll(async () => (await record(t))?.interruption?.pending.length ?? 0).toBe(texts.length);
  return t;
}

describe("messages held by a pause", () => {
  it("survive an update followed by a reboot, and run once when the pause lifts", async () => {
    const first = await holding("one", "two");
    // The update: a graceful stop.
    await first.restart.capture(first.broker.interruptionSnapshot());
    await first.broker.dispose();

    const second = await server(first);
    await second.bootPass();
    expect(second.broker.getStatus("c1")).toBe("queued");
    await expect.poll(async () => (await record(second))?.interruption?.held).toBe(true);

    // The reboot: nothing of `second` runs again, and no ticket is taken.
    const third = await server(second);
    expect((await record(third))?.status).toBe("queued");
    await third.bootPass();
    expect((await record(third))?.status).toBe("queued");
    expect(third.specs).toHaveLength(0);

    await third.pause.resumeProject("p1");
    await expect.poll(() => third.specs.length).toBe(1);
    await expect.poll(() => third.runtime().sent.map((m) => m.text)).toEqual(["one", "two"]);
    expect(third.specs[0]!.resumeSessionId).toBe("s1");
    // Once each, however many restarts put them back.
    expect(await userRows(third)).toEqual(["one", "two"]);
    expect(await notices(third)).toEqual([]);
    // Started, so the next crash must not start it again.
    await expect.poll(async () => (await record(third))?.interruption).toBeUndefined();
  });

  it("keep waiting however long the pause lasts", async () => {
    const first = await holding("one");
    const second = await server(first, () => Date.now() + 30 * DAY);
    await second.bootPass();
    expect(second.broker.getStatus("c1")).toBe("queued");
    expect(second.broker.interruptionSnapshot()).toMatchObject([{ chatId: "c1", pending: [{ text: "one" }] }]);
  });

  it("are not written over by a wake that lands before the boot pass", async () => {
    const first = await holding("one");
    const second = await server(first);
    second.broker.resume((await record(second))!);
    await second.broker.sendMessage("c1", "wake");
    await expect.poll(async () => (await record(second))?.interruption?.pending.map((m) => m.text)).toEqual(["wake"]);
    await second.bootPass();
    await expect.poll(async () => (await record(second))?.interruption?.pending.map((m) => m.text)).toEqual(["one", "wake"]);
  });

  it.each([
    ["Stop", (t: Server) => t.broker.stop("c1")],
    // Saves the chat as it was read before the stop.
    ["a provider switch", (t: Server) => t.broker.setHarness("c1", "claude")],
  ])("stay dropped after %s", async (_how, drop) => {
    const first = await holding("one");
    (first.broker as unknown as { harnesses: unknown }).harnesses = undefined; // Any provider will do.
    await drop(first);
    await expect.poll(async () => (await record(first))?.interruption).toBeUndefined();
    const second = await server(first);
    await second.bootPass();
    expect(second.broker.interruptionSnapshot()).toEqual([]);
  });

  it("do not run in a conversation the human cleared while it waited", async () => {
    const first = await holding();
    first.broker.clearContext("c1");
    await first.broker.sendMessage("c1", "start on X");
    await expect.poll(async () => (await record(first))?.interruption?.pending.map((m) => m.text)).toEqual(["start on X"]);
    expect((await record(first))?.sessionId, "a live process may still need it").toBe("s1");

    const second = await server(first);
    await second.bootPass();
    await second.pause.resumeProject("p1");
    await expect.poll(() => second.specs.length).toBe(1);
    await expect.poll(() => second.runtime().sent.map((m) => m.text)).toEqual(["start on X"]);
    expect(second.specs[0]!.resumeSessionId).toBeUndefined();
  });

  it("leave a chat that only waited to clear its context idle", async () => {
    const first = await holding();
    first.broker.clearContext("c1");
    await expect.poll(async () => (await record(first))?.interruption?.held).toBe(true);
    const second = await server(first);
    await second.bootPass();
    expect(await record(second)).toMatchObject({ status: "idle" });
    expect((await record(second))?.sessionId).toBeUndefined();
  });

  it("keep who sent them, and their pictures", async () => {
    const first = await holding();
    const images = [{ id: "i1", path: "a.png", mimeType: "image/png" }];
    await first.broker.sendMessage("c1", "look", { images, peer: { chatId: "c9", title: "Other" } });
    await expect.poll(async () => (await record(first))?.interruption?.pending).toMatchObject([
      { text: "look", peer: { chatId: "c9" }, images: [{ mimeType: "image/png" }] },
    ]);

    const second = await server(first);
    await second.bootPass();
    await second.pause.resumeProject("p1");
    await expect.poll(() => second.specs.length).toBe(1);
    await expect.poll(() => second.runtime().sent.length).toBe(1);
    // The agent is told which chat is speaking, as it was going to be.
    expect(second.runtime().sent[0]!.text).toContain("c9");
  });
});

describe("a chat the pause cut off", () => {
  it("is still waiting after a reboot, not in error, and gets its note", async () => {
    const first = await server();
    await first.store.saveChat(chat());
    first.broker.create(chat());
    await first.broker.sendMessage("c1", "go");
    await expect.poll(() => first.specs.length).toBe(1);
    first.runtime().emit(init);
    await first.pause.pauseProject("p1");
    first.runtime().emit({ type: "turn-end", ok: false, subtype: "interrupted" } as never);
    await expect.poll(async () => (await record(first))?.status).toBe("queued");

    const second = await server(first);
    await second.bootPass();
    expect((await record(second))?.status).toBe("queued");
    const { notified } = await second.pause.resumeProject("p1");
    expect(notified).toEqual(["c1"]);
    await expect.poll(() => second.specs.length).toBe(1);
  });
});

describe("a chat queued behind the cap", () => {
  it("starts after a crash, where a chat that was running stays in error", async () => {
    const first = await server(undefined, Date.now, 1);
    for (const id of ["c1", "c2"]) {
      await first.store.saveChat(chat(id));
      first.broker.create(chat(id));
      await first.broker.sendMessage(id, `for ${id}`);
    }
    await expect.poll(async () => (await record(first, "c2"))?.interruption?.pending.length).toBe(1);
    await expect.poll(async () => (await record(first, "c1"))?.status).toBe("running");

    const second = await server(first);
    expect((await record(second, "c1"))?.status).toBe("error");
    await second.bootPass();
    await expect.poll(() => second.specs.length).toBe(1);
    await expect.poll(() => second.runtime().sent.map((m) => m.text)).toEqual(["for c2"]);
    expect(await userRows(second, "c2")).toEqual(["for c2"]);
    expect(await notices(second, "c2")).toHaveLength(1);
  });

  it("is dropped by Restart with 'resume agents' off", async () => {
    const first = await holding("one");
    first.restart.skipNextCapture();
    await first.restart.capture(first.broker.interruptionSnapshot());
    await first.broker.dispose();
    const second = await server(first);
    await second.bootPass();
    expect(second.broker.interruptionSnapshot()).toEqual([]);
  });
});
