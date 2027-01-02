import { expect, it } from "vitest";
import { CodexHarness } from "./index.js";
import type { CodexConnection, RpcFrame } from "./rpc.js";

it("writes a title on a thread that starts no MCP servers", async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let hear: (frame: RpcFrame) => void = () => {};
  const conn = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "thread/start") return { thread: { id: "t1" } };
      if (method === "turn/start") {
        hear({ method: "item/completed", params: { item: { type: "agentMessage", text: "Leaky tap" } } });
        hear({ method: "turn/completed", params: { turn: { status: "completed" } } });
      }
      return {};
    },
    onThread: (_id: string, listener: typeof hear) => {
      hear = listener;
      return () => {};
    },
  } as unknown as CodexConnection;
  const harness = new CodexHarness({
    runtime: { kind: "codex", source: "installed", available: true, path: "codex" },
    acquire: () => ({ conn, release: () => {} }),
  });

  expect(await harness.generateText({ prompt: "Title this", purpose: "title" })).toBe("Leaky tap");

  // Codex refuses `isolatedDynamicTools` unless both instructions are there, so a title would fail outright.
  expect(calls.find((c) => c.method === "thread/start")!.params).toMatchObject({
    isolatedDynamicTools: true,
    ephemeral: true,
    developerInstructions: expect.any(String),
    baseInstructions: expect.any(String),
  });
});
