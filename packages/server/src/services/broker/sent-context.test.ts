/** What the model was given at the start, written on the transcript once and pointed at after that. Driven through the broker. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readSentContext } from "@dispatch/shared";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

// The default is a second, which these waits outlast on a machine that is busy.
vi.setConfig({ expect: { poll: { timeout: 10_000 } } });

let t: ScriptedBroker;
afterEach(() => t.dispose());

const init = (over: Record<string, unknown> = {}) => ({ type: "init", sessionId: "s1", model: "m", ...over }) as never;
/** Each init row's id, and what it says was sent. */
const written = async (chatId = "c1") =>
  (await t.rows(chatId)).filter((r) => r.kind === "system" && r.subtype === "init").map((r) => ({ id: r.id, sent: readSentContext((r as { data?: unknown }).data) }));

/** End the session and start the next one, which builds the prompt again. */
async function again(before?: () => Promise<unknown>): Promise<void> {
  await t.broker.stop("c1");
  await before?.();
  const n = t.specs.length;
  await t.broker.sendMessage("c1", "again");
  await expect.poll(() => t.specs.length).toBe(n + 1);
  await t.finish("c1", init());
}

describe("the sent context on an init row", () => {
  it("is written in full, then pointed at while the prompt stays the same", async () => {
    t = await scriptedBroker();
    await t.start();
    await t.finish("c1", init());
    await again();
    await again();
    const [first, second, third] = await written();
    expect(first!.sent!.sections.some((s) => s.text.length > 0)).toBe(true);
    expect(first!.sent!.sameAs).toBeUndefined();
    expect([second!.sent!.sameAs, third!.sent!.sameAs]).toEqual([first!.id, first!.id]);
    expect(second!.sent!.sections.every((s) => s.text === "")).toBe(true);
    expect(second!.sent!.sections.map((s) => [s.id, s.chars])).toEqual(first!.sent!.sections.map((s) => [s.id, s.chars]));
  });

  it("is written in full again when the prompt changed, and that row is the one pointed at from then on", async () => {
    t = await scriptedBroker({ capabilities: { subagents: true } });
    await t.start();
    await t.finish("c1", init());
    await again(async () => {
      await t.store.saveAgent({ id: "builder", name: "builder", instructions: "Build it.", permissionMode: "default", scope: "global" } as never);
      await t.broker.setAgent("c1", "builder");
    });
    await again();
    const [, second, third] = await written();
    expect(second!.sent!.sameAs).toBeUndefined();
    expect(second!.sent!.sections.some((s) => s.text.includes("Build it."))).toBe(true);
    expect(third!.sent!.sameAs).toBe(second!.id);
  });

  it("is written once per start: a second init from the same process has none", async () => {
    t = await scriptedBroker();
    await t.start();
    await t.finish("c1", init(), init());
    expect((await written()).map((w) => Boolean(w.sent))).toEqual([true, false]);
  });

  it("is forgotten with the chat, and is each chat's own", async () => {
    t = await scriptedBroker();
    await t.start();
    await t.finish("c1", init());
    await t.start({ id: "c2" });
    await t.finish("c2", init());
    expect((await written("c2"))[0]!.sent!.sameAs).toBeUndefined();
    await t.broker.stop("c1");
    t.broker.drop("c1");
    t.broker.resume((await t.store.getChat("c1"))!);
    await again();
    expect((await written())[1]!.sent!.sameAs).toBeUndefined();
  });
});
