/** A second message that arrives while a chat's process is still being started joins that start; it never makes another. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_UNAVAILABLE, type Chat } from "@dispatch/shared";
import { HarnessRegistry } from "../../harness/index.js";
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
