/** The composer meter: when a reading is pushed, and what "how full" is answered from. Driven through the broker. */
import { afterEach, describe, expect, it } from "vitest";
import type { ContextUsage } from "@dispatch/shared";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

let t: ScriptedBroker;
afterEach(() => t.dispose());

const limitTo = (tokens: number) =>
  t.store.updateSettings((s) => ({ ...s, harness: { ...s.harness, contextLimits: { perChatTokens: tokens } } }) as never);
const breakdown = (over: Partial<ContextUsage>): ContextUsage => ({
  totalTokens: 250, maxTokens: 1_000, percentage: 25, categories: [{ name: "Tools", tokens: 9 }], ...over,
});

describe("the context meter", () => {
  it("pushes a reading only when it moves", async () => {
    t = await scriptedBroker();
    await t.start();
    await t.finish("c1",
      { type: "usage", contextTokens: 10, contextWindow: 1_000 },
      { type: "usage", contextTokens: 10, contextWindow: 1_000 },
      { type: "usage", contextTokens: 20 },
      { type: "usage", contextWindow: 2_000 },
      { type: "usage" });
    const pushed = t.events.flatMap((e) => (e.type === "chat-context" ? [[e.contextTokens, e.contextWindow]] : []));
    expect(pushed).toEqual([[10, 1_000], [20, 1_000], [20, 2_000]]);
    expect((await t.rows("c1")).find((r) => r.kind === "result")).toMatchObject({ contextTokens: 20, contextWindow: 2_000 });
  });

  it("answers from the runtime's breakdown, against the chat's limit when that is smaller", async () => {
    t = await scriptedBroker();
    await limitTo(400);
    await t.start();
    t.runtime().contextUsage = async () => breakdown({});
    expect(await t.broker.getContextUsage("c1")).toEqual(breakdown({ maxTokens: 400, percentage: 62.5 }));
    // A window under the limit is the honest denominator.
    t.runtime().contextUsage = async () => breakdown({ maxTokens: 300, percentage: 83.3 });
    expect(await t.broker.getContextUsage("c1")).toEqual(breakdown({ maxTokens: 300, percentage: 83.3 }));
  });

  it("falls back to the two totals when the breakdown is missing, empty or fails", async () => {
    t = await scriptedBroker();
    await limitTo(400);
    await t.start();
    await t.finish("c1", { type: "usage", contextTokens: 100, contextWindow: 1_000 });
    t.runtime().contextWindow = async () => 800;
    const totals = { totalTokens: 100, maxTokens: 400, percentage: 25, categories: [] };
    for (const contextUsage of [undefined, async () => undefined, async () => breakdown({ maxTokens: 0 }), async () => Promise.reject(new Error("old CLI"))]) {
      t.runtime().contextUsage = contextUsage;
      expect(await t.broker.getContextUsage("c1")).toEqual(totals);
    }
    t.runtime().contextWindow = async () => undefined;
    expect(await t.broker.getContextUsage("c1")).toBeNull();
  });

  it("has nothing to say about a chat with no live runtime", async () => {
    t = await scriptedBroker();
    expect(await t.broker.getContextUsage("nobody")).toBeNull();
  });
});
