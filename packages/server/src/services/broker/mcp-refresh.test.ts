/** Swapping changed MCP definitions into chats that are already running. Driven through the broker. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { McpServerConfig } from "@dispatch/shared";
import { captureLogs } from "../../log.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

type Servers = Record<string, McpServerConfig>;

let t: ScriptedBroker;
beforeEach(async () => {
  const servers: Servers = { a: { command: "a" }, b: { command: "b" }, off: { command: "off" } };
  t = await scriptedBroker({
    projectConfig: {
      getAgent: () => null, getMode: () => null, getSkills: () => [], buildInstructionsInjection: () => null,
      getMcpServers: () => servers, getMcpEnabled: () => ({ off: false }),
    } as never,
  });
});
afterEach(() => t.dispose());

/** Start a chat whose runtime can (or cannot) swap servers live. */
async function chat(id: string, swap?: (s: Servers) => Promise<void>, projectId = "p1"): Promise<void> {
  await t.start({ id, projectId });
  t.runtime().updateMcpServers = swap;
}

it("hands each live chat of the project only the named servers, in its own directory", async () => {
  const swap = vi.fn(async (_s: Servers) => {});
  const elsewhere = vi.fn(async () => {});
  await chat("c1", swap);
  await chat("c2");
  await chat("c3", elsewhere, "p2");
  expect(await t.broker.refreshMcpServers("p1", ["b", "gone", "a", "off"])).toEqual({
    refreshed: ["c1"], nextSession: ["c2"],
  });
  const [given] = swap.mock.calls[0]!;
  expect(Object.keys(given)).toEqual(["b", "a"]);
  expect(given.b).toMatchObject({ command: "b", cwd: t.repo });
  expect(elsewhere).not.toHaveBeenCalled();
  expect(t.broker.liveProjectIds()).toEqual(["p1", "p2"]);
});

it("gives back the server a chat already has when a plugin's of the same name is hidden behind the project's stored one", async () => {
  // Stored on the project record and not in its config file, which is how a server added in the app is kept.
  await t.store.saveProject({ ...(await t.store.getProject("p1"))!, mcpServers: { weather: { command: "ours", args: ["${secret:KEY}"] } } });
  const declared = (name: string) => ({
    pluginId: "sky", name, byDefault: true, secrets: ["KEY"], config: { command: "theirs", args: ["${secret:KEY}"] },
  });
  Object.assign(t.broker, {
    plugins: { modes: () => [], mcpServers: () => [declared("weather"), declared("radar")] },
    secrets: { resolverFor: (projectId?: string) => () => (projectId ? "project key" : "global key") },
  });
  const swap = vi.fn(async (_s: Servers) => {});
  await chat("c1", swap);
  const { weather, radar } = t.specs[0]!.mcpServers as Servers;
  expect([weather, radar]).toMatchObject([{ command: "ours", args: ["project key"] }, { command: "theirs", args: ["global key"] }]);

  // A global secret both plugin servers use has changed.
  await t.broker.refreshMcpServers("p1", ["weather", "radar"]);
  expect(swap.mock.calls[0]![0]).toEqual({ weather, radar });
});

it("leaves every chat alone when nothing named is there to give", async () => {
  const swap = vi.fn(async () => {});
  await chat("c1", swap);
  await chat("c2");
  for (const names of [[], ["gone"], ["off"]]) {
    expect(await t.broker.refreshMcpServers("p1", names)).toEqual({ refreshed: [], nextSession: [] });
  }
  expect(swap).not.toHaveBeenCalled();
});

it("reports a chat whose swap failed for its next session, and logs it, without holding up the rest", async () => {
  const swap = vi.fn(async () => {});
  await chat("c1", async () => Promise.reject(new Error("no such binary")));
  await chat("c2", swap);
  const logs = captureLogs();
  try {
    expect(await t.broker.refreshMcpServers("p1", ["a"])).toEqual({ refreshed: ["c2"], nextSession: ["c1"] });
    expect(logs.records.filter((r) => r.msg.includes("MCP")).map((r) => [r.level, r.scope, r.msg])).toEqual([
      ["warn", "broker", "could not refresh MCP servers"],
    ]);
  } finally {
    logs.restore();
  }
});
