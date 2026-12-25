/**
 * The model on the chat record is the one the person picked, or absent when they picked none. What the runtime says
 * it resolved that to ("opus" → "claude-opus-5-6[1m]") is reported, and never saved over the pick.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { McpServerConfig } from "@dispatch/shared";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

const RESOLVED = "claude-opus-5-6[1m]";
const init = { type: "init", sessionId: "s1", model: RESOLVED } as const;

let t: ScriptedBroker;
afterEach(() => t.dispose());

/** Two servers, one of them switched off for "opus" in this install's settings. */
async function brokerWithAModelRule(): Promise<void> {
  const servers: Record<string, McpServerConfig> = { heavy: { command: "heavy" }, light: { command: "light" } };
  t = await scriptedBroker({
    projectConfig: {
      getAgent: () => null, getMode: () => null, getSkills: () => [], buildInstructionsInjection: () => null,
      getMcpServers: () => servers, getMcpEnabled: () => undefined,
    } as never,
  });
  await t.store.updateSettings((s) => ({
    ...s,
    mcpEnabledFor: { "codex/opus": { heavy: false } },
    subscriptions: [{ id: "one", name: "One", provider: "codex" }, { id: "two", name: "Two", provider: "codex", configDir: t.worktree }],
  }) as typeof s);
}

/** Forget the session, as a server restart does, and send again from the saved record. */
async function restart(): Promise<void> {
  await t.broker.stop("c1");
  t.broker.drop("c1");
  t.broker.resume((await t.store.getChat("c1"))!);
}

async function sendAndSpec(text: string) {
  const before = t.specs.length;
  await t.broker.sendMessage("c1", text);
  await expect.poll(() => t.specs.length).toBe(before + 1);
  return t.specs.at(-1)!;
}

describe("the model a chat was given", () => {
  it("is not replaced by the id the runtime resolved it to", async () => {
    t = await scriptedBroker();
    await t.start({ model: "opus" });
    await t.finish("c1", init);
    expect(await t.store.getChat("c1")).toMatchObject({ model: "opus", sessionId: "s1" });
    expect((await t.rows("c1")).find((r) => r.kind === "system")).toMatchObject({ data: { model: RESOLVED } });
  });

  it("is what the live session answers with, and only a chat nobody chose one for answers with the runtime's id", async () => {
    t = await scriptedBroker();
    await t.start({ model: "opus" });
    await t.finish("c1", init);
    expect(t.broker.getSession("c1")!.model).toBe("opus");
    await t.start({ id: "c2" });
    await t.finish("c2", init);
    expect(t.broker.getSession("c2")!.model).toBe(RESOLVED);
  });

  it("stays unset on a chat that follows the default, so a changed default still reaches it", async () => {
    t = await scriptedBroker();
    const defaultModel = (model: string) =>
      t.store.updateSettings((s) => ({ ...s, harness: { ...s.harness, defaults: { codex: { model } } } }) as typeof s);
    await defaultModel("opus");
    await t.start();
    expect(t.specs[0]!.model).toBe("opus");
    await t.finish("c1", init);
    expect((await t.store.getChat("c1"))!.model).toBeUndefined();

    await defaultModel("sonnet");
    await restart();
    expect((await sendAndSpec("again")).model).toBe("sonnet");
  });

  it("still matches its MCP switches after a restart", async () => {
    await brokerWithAModelRule();
    await t.start({ model: "opus" });
    expect(Object.keys(t.specs[0]!.mcpServers ?? {})).toEqual(["light"]);
    await t.finish("c1", init);
    await restart();
    const spec = await sendAndSpec("again");
    expect([spec.model, Object.keys(spec.mcpServers ?? {})]).toEqual(["opus", ["light"]]);
  });

  it("still matches its MCP switches after an account switch", async () => {
    await brokerWithAModelRule();
    await t.start({ model: "opus", subscriptionId: "one" });
    await t.finish("c1", init);
    await t.broker.setSubscription("c1", "two");
    const spec = await sendAndSpec("again");
    expect([spec.model, Object.keys(spec.mcpServers ?? {})]).toEqual(["opus", ["light"]]);
  });
});
