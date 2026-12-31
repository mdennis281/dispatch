import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WAKE_MAX_PER_CHAT, wakeTime, type Chat, type ChatStatus, type MessagePart, type PeerSender } from "@dispatch/shared";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { removeTemp } from "../temp.testkit.js";
import { ChatWakes, WAKE_RETRY_MS } from "./chat-wakes.js";

const T0 = Date.UTC(2026, 10, 4, 12);
const HOUR = 3_600_000;

let dir: string;
let store: Store;
let now: number;
let statuses: Map<string, ChatStatus>;
let sent: { chatId: string; text: string; parts: MessagePart[]; peer?: PeerSender }[];
let sendFails: string | undefined;
let duringSend: (() => Promise<void>) | undefined;

/** A fresh service over the same rows: what a restart leaves. */
const service = () =>
  new ChatWakes({
    store,
    bus: new EventBus(),
    now: () => now,
    getStatus: (id) => statuses.get(id),
    send: async (chatId, text, opts) => {
      await duringSend?.();
      if (sendFails) throw new Error(sendFails);
      sent.push({ chatId, text, ...opts });
    },
  });

const chat = (id: string, over: Partial<Chat> = {}): Chat =>
  ({ id, projectId: "p1", title: `Chat ${id}`, worktrees: [], prs: [], createdAt: T0, ...over }) as Chat;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "wakes-"));
  store = new Store(dir);
  await store.init();
  await store.saveChat(chat("a"));
  await store.saveChat(chat("b"));
  now = T0;
  statuses = new Map();
  sent = [];
  sendFails = undefined;
  duringSend = undefined;
});
afterEach(async () => {
  store.close();
  await removeTemp(dir);
});

describe("ChatWakes", () => {
  it("delivers a chat's own wake once, when due, across a restart", async () => {
    await service().queue({ from: "a", to: "a", message: "Check the deploy", at: T0 + HOUR });
    const wakes = service();
    await wakes.sweep();
    expect(sent).toEqual([]);

    now = T0 + HOUR;
    await wakes.sweep();
    await wakes.sweep();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ chatId: "a", parts: [{ kind: "brief" }] });
    expect(sent[0]!.text).toContain("Check the deploy");
    expect(sent[0]!.peer).toBeUndefined();
    expect(await wakes.list("a")).toEqual([]);
  });

  it("attributes another chat's wake to that chat", async () => {
    const wakes = service();
    await wakes.queue({ from: "a", to: "b", message: "Rebase now", at: T0 + HOUR });
    now += HOUR;
    await wakes.sweep();
    expect(sent[0]).toMatchObject({ chatId: "b", peer: { chatId: "a", title: "Chat a", projectId: "p1" } });
    expect(sent[0]!.parts).toContainEqual({ kind: "text", text: "Rebase now" });
  });

  it.each(["running", "waiting", "queued", "awaiting-input"] as const)("keeps a due wake queued while its chat is %s", async (status) => {
    const wakes = service();
    await wakes.queue({ from: "a", to: "a", message: "m", at: T0 + HOUR });
    now += HOUR;
    statuses.set("a", status);
    await wakes.sweep();
    expect(sent).toEqual([]);
    expect(await wakes.list("a")).toHaveLength(1);
    statuses.set("a", "idle");
    await wakes.sweep();
    expect(sent).toHaveLength(1);
  });

  it("retries a failed delivery, then says in the chat that it gave up", async () => {
    const wakes = service();
    await wakes.queue({ from: "a", to: "a", message: "Check it", at: T0 + HOUR });
    now += HOUR;
    sendFails = "signed out";
    await wakes.sweep();
    expect(await wakes.list("a")).toMatchObject([{ attempts: 1, lastError: "signed out", at: T0 + HOUR }]);
    for (const delay of WAKE_RETRY_MS) {
      now += delay;
      await wakes.sweep();
    }
    expect(await wakes.list("a")).toEqual([]);
    expect(await store.readMessages("a")).toMatchObject([{ kind: "notice", level: "error", text: expect.stringContaining("Check it") }]);
  });

  it("refuses a cancel while the message is being handed over, and takes one again after it failed", async () => {
    const wakes = service();
    const queued = await wakes.queue({ from: "a", to: "a", message: "m", at: T0 + HOUR });
    const id = queued.ok ? queued.wake.id : "";
    now += HOUR;
    sendFails = "signed out";
    let accepted: boolean | undefined;
    duringSend = async () => { accepted = await wakes.cancel(id, "a"); };
    await wakes.sweep();
    expect(accepted).toBe(false);
    expect(await wakes.cancel(id, "a")).toBe(true);
    expect(await wakes.list("a")).toEqual([]);
  });

  it("does not wake an archived chat", async () => {
    const wakes = service();
    await wakes.queue({ from: "a", to: "b", message: "m", at: T0 + HOUR });
    await store.patchChat("b", { archived: true });
    now += HOUR;
    await wakes.sweep();
    expect(sent).toEqual([]);
    expect(await wakes.list("b")).toEqual([]);
    expect(await wakes.queue({ from: "a", to: "b", message: "m", at: now + HOUR })).toMatchObject({ ok: false });
  });

  it("lets only the sender and the target cancel", async () => {
    await store.saveChat(chat("c"));
    const wakes = service();
    const queued = await wakes.queue({ from: "a", to: "b", message: "m", at: T0 + HOUR });
    const id = queued.ok ? queued.wake.id : "";
    expect(await wakes.cancel(id, "c")).toBe(false);
    expect(await wakes.cancel(id, "a")).toBe(true);
    expect(await wakes.cancel(id, "a")).toBe(false);
  });

  it("refuses an unknown chat and one with too many queued", async () => {
    const wakes = service();
    expect(await wakes.queue({ from: "a", to: "nope", message: "m", at: T0 + HOUR })).toMatchObject({ ok: false });
    for (let i = 0; i < WAKE_MAX_PER_CHAT; i++) await wakes.queue({ from: "a", to: "b", message: "m", at: T0 + HOUR });
    expect(await wakes.queue({ from: "a", to: "b", message: "m", at: T0 + HOUR })).toMatchObject({ ok: false });
  });
});

describe("wakeTime", () => {
  it("takes seconds, an offset, or a server-local time", () => {
    expect(wakeTime({ inSeconds: 90 }, T0)).toEqual({ ok: true, at: T0 + 90_000 });
    expect(wakeTime({ at: "2026-11-04T09:00-06:00" }, T0)).toEqual({ ok: true, at: Date.UTC(2026, 10, 4, 15) });
    expect(wakeTime({ at: "2026-11-05 09:00" }, T0)).toEqual({ ok: true, at: new Date(2026, 10, 5, 9).getTime() });
  });

  it("refuses a bare date, the past, both, neither and nonsense", () => {
    for (const bad of [{ at: "2026-11-05" }, { at: "2026-11-01T09:00Z" }, { at: "tomorrow" }, {}, { at: "2026-11-05T09:00Z", inSeconds: 90 }, { inSeconds: 5 }]) {
      expect(wakeTime(bad, T0).ok, JSON.stringify(bad)).toBe(false);
    }
  });
});
