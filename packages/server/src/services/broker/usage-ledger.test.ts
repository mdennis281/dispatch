/**
 * What a finished turn is booked as, on the paths the Claude-shaped tests in
 * `session-broker.test.ts` do not reach. Driven through the broker.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { TokenFigures } from "@dispatch/shared";
import type { MetricsService } from "../metrics.js";
import type { TokenLedger, TokenLine } from "../metrics-tokens.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

let t: ScriptedBroker;
afterEach(() => t.dispose());

const figures = (input: number, costUsd?: number): TokenFigures => ({
  input, output: 0, cacheRead: 0, cacheWrite: 0, ...(costUsd !== undefined ? { costUsd } : {}),
});
const turnEnd = (over: object) => ({ type: "turn-end", ok: true, subtype: "success", ...over }) as const;

async function withLedger(): Promise<TokenLine[][]> {
  const booked: TokenLine[][] = [];
  t = await scriptedBroker({ tokens: { record: (lines: TokenLine[]) => void booked.push(lines) } as unknown as TokenLedger });
  return booked;
}

const resultCosts = async (): Promise<(number | undefined)[]> =>
  (await t.rows("c1")).flatMap((r) => (r.kind === "result" ? [r.turnCostUsd] : []));

describe("booking a finished turn", () => {
  it("books a runtime with no per-model split to the model the session reported, at the turn's own cost", async () => {
    const booked = await withLedger();
    await t.start();
    await t.finish("c1",
      { type: "init", sessionId: "s1", model: "gpt-test" },
      turnEnd({ costUsd: 3, durationMs: 7, turnTokens: figures(10) }));
    await t.broker.sendMessage("c1", "again");
    await t.finish("c1", turnEnd({ costUsd: 5, turnTokens: figures(4) }));
    expect(booked.map((lines) => lines.map(({ resultId, ts, ...line }) => line))).toEqual([
      [{
        projectId: "p1", chatId: "c1", harness: "codex", subscriptionId: "codex", turn: 0, durationMs: 7,
        input: 10, output: 0, cacheRead: 0, cacheWrite: 0, model: "gpt-test", costUsd: 3,
      }],
      [{
        projectId: "p1", chatId: "c1", harness: "codex", subscriptionId: "codex", turn: 1, durationMs: undefined,
        input: 4, output: 0, cacheRead: 0, cacheWrite: 0, model: "gpt-test", costUsd: 2,
      }],
    ]);
    const results = (await t.rows("c1")).filter((r) => r.kind === "result");
    expect(booked.map((lines) => lines[0]!.resultId)).toEqual(results.map((r) => r.id));
  });

  it("books nothing for a turn that reported no tokens, and nothing for a model that spent none", async () => {
    const booked = await withLedger();
    await t.start();
    await t.finish("c1", turnEnd({ modelUsage: { a: figures(5), idle: figures(0) } }));
    await t.broker.sendMessage("c1", "again");
    await t.finish("c1", turnEnd({ modelUsage: { a: figures(5), idle: figures(0), b: figures(0, 0.5) } }));
    await t.broker.sendMessage("c1", "again");
    await t.finish("c1", turnEnd({}));
    expect(booked.map((lines) => lines.map((l) => [l.model, l.input, l.costUsd]))).toEqual([[["a", 5, undefined]], [["b", 0, 0.5]], []]);
  });

  it("falls back to the turn's own figures once, for a chat older than the baseline, then diffs", async () => {
    const booked = await withLedger();
    await t.start({ sessionId: "s1", model: "gpt-test" });
    await t.finish("c1", turnEnd({ costUsd: 40, turnTokens: figures(3), modelUsage: { a: figures(500) } }));
    await t.broker.sendMessage("c1", "again");
    await t.finish("c1", turnEnd({ costUsd: 41, turnTokens: figures(9), modelUsage: { a: figures(507) } }));
    expect(booked.map((lines) => lines.map((l) => [l.model, l.input, l.costUsd]))).toEqual([
      [["gpt-test", 3, undefined]],
      [["a", 7, undefined]],
    ]);
    expect(await resultCosts()).toEqual([undefined, 1]);
    // Written behind the turn, so it can land after the chat reads idle.
    await expect.poll(async () => {
      const saved = await t.store.getChat("c1");
      return [saved?.costBaselineUsd, saved?.tokenBaseline];
    }).toEqual([41, { a: figures(507) }]);
  });

  it("starts counting again when the native session is retired", async () => {
    const booked = await withLedger();
    await t.dispose();
    t = await scriptedBroker({
      capabilities: { liveModelSwitch: false },
      tokens: { record: (lines: TokenLine[]) => void booked.push(lines) } as unknown as TokenLedger,
    });
    await t.start();
    await t.finish("c1",
      { type: "init", sessionId: "s1", model: "one" },
      turnEnd({ costUsd: 10, modelUsage: { one: figures(100) } }));
    // This runtime cannot switch model live, so the thread is retired.
    await t.broker.setModel("c1", "two");
    await expect.poll(async () => (await t.store.getChat("c1"))?.costBaselineUsd).toBeUndefined();
    expect((await t.store.getChat("c1"))?.tokenBaseline).toBeUndefined();
    await t.start({ model: "two" });
    // A total ABOVE the old one: measured against it this would read as 2 and 5.
    await t.finish("c1", turnEnd({ costUsd: 12, modelUsage: { one: figures(105) } }));
    expect(await resultCosts()).toEqual([10, 12]);
    expect(booked.at(-1)!.map((l) => [l.model, l.input])).toEqual([["one", 105]]);
  });

  it("does not announce the bookkeeping it writes to the chat record", async () => {
    await withLedger();
    await t.start();
    await t.finish("c1", { type: "init", sessionId: "s1" });
    await t.broker.sendMessage("c1", "again");
    await t.finish("c1", turnEnd({ costUsd: 1, modelUsage: { a: figures(1) } }));
    await expect.poll(async () => (await t.store.getChat("c1"))?.tokenBaseline).toBeDefined();
    const broadcast = t.events.flatMap((e) => (e.type === "chat-update" ? [e.chat] : []));
    expect(broadcast.some((c) => c.costBaselineUsd !== undefined || c.tokenBaseline !== undefined)).toBe(false);
  });
});

describe("a ledger that breaks", () => {
  it("never breaks the turn", async () => {
    const boom = () => {
      throw new Error("ledger down");
    };
    t = await scriptedBroker({ metrics: { record: boom, openSpan: boom, closeSpan: boom } as unknown as MetricsService });
    await t.start();
    await t.finish("c1",
      { type: "tool-use", toolUseId: "tu", name: "Bash", input: { command: "ls" } },
      { type: "tool-result", toolUseId: "tu", ok: true, content: "ok" });
    expect((await t.rows("c1")).map((r) => r.kind)).toEqual(expect.arrayContaining(["tool_use", "tool_result", "result"]));
    expect(t.broker.getStatus("c1")).toBe("idle");
  });
});
