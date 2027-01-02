/** A provider that is switched off while its chats are in every state one can be in. Any provider: the runtime is scripted. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { CODEX_PROVIDER } from "@dispatch/plugin-codex/descriptor";
import { PROVIDER_UNAVAILABLE, type Chat } from "@dispatch/shared";
import type { HarnessRegistry } from "../../harness/index.js";
import { providerHost } from "../wiring/provider-host.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

// The default is a second, which these waits outlast on a machine that is busy.
vi.setConfig({ expect: { poll: { timeout: 10_000 } } });

let t: ScriptedBroker;
afterEach(async () => {
  vi.restoreAllMocks();
  await t.dispose();
});

const init = { type: "init", sessionId: "s1", model: "m" } as const;
// The id and not the name, which went with the provider. A message refused while it is off says the same.
const REASON = "codex is not available — its provider plugin is disabled or not installed.";
const status = () => t.broker.getStatus("c1");
const sent = () => t.runtime().sent.map((m) => m.text);
const errors = async () => (await t.rows("c1")).flatMap((r) => ((r.kind === "notice" && r.level === "error") || (r.kind === "result" && r.isError) ? [r.kind === "notice" ? r.text : r.result] : []));

/** Switch a provider off as its plugin does. Returns what brings it back. */
async function switchOff(kind = "codex", goingDown = false): Promise<() => void> {
  const { harnesses } = t.broker as unknown as { harnesses: HarnessRegistry };
  const harness = harnesses.find(kind);
  const host = providerHost({
    bus: t.bus, broker: t.broker, harnesses, logins: { refresh: async () => undefined as never, forget: () => {} }, goingDown: () => goingDown,
  });
  await host.unregister(kind);
  return () => host.register(harness!, CODEX_PROVIDER);
}

/** A chat in the middle of an answer. */
async function answering(): Promise<void> {
  t = await scriptedBroker();
  await t.start();
  t.runtime().emit(init);
  await expect.poll(async () => (await t.rows("c1")).some((r) => r.kind === "system")).toBe(true);
  expect(status()).toBe("running");
}

/** The next message is taken by a new runtime, which goes on with the conversation. */
async function goesOn(back: () => void): Promise<void> {
  const before = t.specs.length;
  back();
  await t.broker.sendMessage("c1", "two");
  await expect.poll(() => t.specs.length).toBe(before + 1);
  await expect.poll(sent).toEqual(["two"]);
  expect(t.specs[before]!.resumeSessionId).toBe("s1");
  await t.finish("c1", init);
  expect(status()).toBe("idle");
}

describe("a chat whose provider is switched off", () => {
  it("in the middle of an answer ends with the reason, once, and goes on when the provider is back", async () => {
    await answering();
    const back = await switchOff();
    await expect.poll(status).toBe("error");
    await expect.poll(errors).toEqual([`Session error: ${REASON}`]);
    expect(t.events.filter((e) => e.type === "error")).toMatchObject([{ chatId: "c1", message: REASON, code: PROVIDER_UNAVAILABLE }]);
    await expect(t.broker.sendMessage("c1", "still there?")).rejects.toThrow(REASON);
    await goesOn(back);
  });

  it("is never seen at rest on the way there, which a chat waiting on it takes for finished", async () => {
    await answering();
    const seen: string[] = [];
    t.bus.on("chat-status", (e) => void seen.push(e.status));
    await switchOff();
    await expect.poll(status).toBe("error");
    expect(seen).toEqual(["error"]);
  });

  it("while it asks a question loses the card with the turn", async () => {
    await answering();
    t.runtime().emit({ type: "permission-request", requestId: "r1", toolName: "Bash", input: { command: "ls" } });
    await t.card();
    const back = await switchOff();
    await expect.poll(status).toBe("error");
    expect(t.broker.pendingPermissionSnapshot()).toEqual([]);
    await expect.poll(errors).toEqual([`Session error: ${REASON}`]);
    await goesOn(back);
  });

  it("says it once when the runtime reports its own end as well", async () => {
    await answering();
    const runtime = t.runtime();
    const dispose = runtime.dispose.bind(runtime);
    vi.spyOn(runtime, "dispose").mockImplementation(() => {
      runtime.emit({ type: "turn-end", ok: false, subtype: "error", result: "connection disposed" });
      return dispose();
    });
    await switchOff();
    await expect.poll(status).toBe("error");
    await expect.poll(errors).toEqual([`Session error: ${REASON}`]);
  });

  it("ends even if the runtime never lets go", async () => {
    await answering();
    vi.spyOn(t.runtime(), "dispose").mockReturnValue(new Promise(() => {}));
    await switchOff();
    await expect.poll(status).toBe("error");
    await expect.poll(errors).toEqual([`Session error: ${REASON}`]);
  });

  it("while its process is being started never gets one", async () => {
    t = await scriptedBroker();
    t.broker.create(await t.store.saveChat({
      id: "c1", projectId: "p1", title: "T", modeId: "auto", effort: "medium", model: "m", harness: "codex", worktrees: [], prs: [], createdAt: 1,
    } as unknown as Chat));
    let go!: () => void;
    const broker = t.broker as unknown as { buildOptions: (...a: unknown[]) => Promise<unknown> };
    const build = broker.buildOptions.bind(t.broker);
    const held = vi.spyOn(broker, "buildOptions").mockImplementation(async (...a) => {
      await new Promise<void>((resolve) => (go = resolve));
      return build(...a);
    });
    await t.broker.sendMessage("c1", "one");
    await expect.poll(() => held.mock.calls.length).toBe(1);
    await switchOff();
    await expect.poll(status).toBe("error");
    go();
    await new Promise((r) => setTimeout(r, 50));
    expect(t.specs).toHaveLength(0);
    await expect.poll(errors).toEqual([`Session error: ${REASON}`]);
  });

  it("at rest loses only its runtime, without a word, and gets a new one when the provider is back", async () => {
    await answering();
    await t.finish("c1");
    const { abortSignal } = t.specs[0]!;
    const attention = t.events.filter((e) => e.type === "attention-add").length;
    const back = await switchOff();
    expect(abortSignal!.aborted).toBe(true);
    expect(status()).toBe("idle");
    expect(await errors()).toEqual([]);
    expect(t.events.filter((e) => e.type === "attention-add")).toHaveLength(attention);
    await goesOn(back);
  });

  it("with a message held by a pause keeps the message", async () => {
    await answering();
    await t.finish("c1");
    await t.broker.pauseChat("c1");
    await t.broker.sendMessage("c1", "held");
    expect(status()).toBe("queued");
    await switchOff();
    expect(status()).toBe("queued");
    expect(t.broker.interruptionSnapshot()).toMatchObject([{ chatId: "c1", status: "queued", pending: [{ text: "held" }] }]);
    expect(await errors()).toEqual([]);
  });

  it("waits for a plugin that is only being updated, when it was sent its message as that began", async () => {
    let back!: () => void;
    const updated = new Promise<void>((resolve) => (back = resolve));
    // It begins between the look a send takes and the one its start does: a message that waited its turn.
    let looks = 0;
    t = await scriptedBroker();
    Object.assign(t.broker, { plugins: { restartingProvider: () => ++looks > 1, activationSettled: () => updated, modes: () => [], mcpServers: () => [] } });
    t.broker.create(await t.store.saveChat({
      id: "c1", projectId: "p1", title: "T", modeId: "auto", effort: "medium", model: "m", harness: "codex", worktrees: [], prs: [], createdAt: 1,
    } as unknown as Chat));
    await t.broker.sendMessage("c1", "one");
    await expect.poll(status).toBe("running");
    const register = await switchOff();
    await new Promise((r) => setTimeout(r, 30));
    expect(status()).toBe("running");
    register();
    back();
    await expect.poll(() => t.specs.length).toBe(1);
    await expect.poll(sent).toEqual(["one"]);
    expect(await errors()).toEqual([]);
  });

  it("is left alone when it was another provider", async () => {
    await answering();
    await switchOff("goose");
    await t.finish("c1");
    expect(t.specs).toHaveLength(1);
    expect(await errors()).toEqual([]);
  });

  // The next boot resumes what was running, by the list taken after the plugins have gone.
  it("still counts as interrupted when it is the server that is going down", async () => {
    await answering();
    await switchOff("codex", true);
    await new Promise((r) => setTimeout(r, 50));
    expect(t.broker.interruptionSnapshot()).toMatchObject([{ chatId: "c1", status: "running" }]);
    expect(await errors()).toEqual([]);
  });
});
