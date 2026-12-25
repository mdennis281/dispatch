/** A Codex chat whose shared app-server goes away while it answers: the real adapter and connection, on a scripted process. */
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Chat } from "@dispatch/shared";
import { CODEX_PROVIDER } from "@dispatch/plugin-codex/descriptor";
import { CodexHarness, acquireCodexConnection, type CodexProcess } from "@dispatch/plugin-codex/harness";
import { HarnessRegistry } from "../../harness/index.js";
import { providerHost } from "../wiring/provider-host.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

// The default is a second, which these waits outlast on a machine that is busy.
vi.setConfig({ expect: { poll: { timeout: 10_000 } } });

/** An app-server that starts what it is asked to, and finishes a turn when told. */
function appServer() {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const stdout = new PassThrough();
  const say = (frame: unknown): void => void stdout.write(JSON.stringify(frame) + "\n");
  let exited: (code: number | null) => void = () => {};
  const proc: CodexProcess = {
    stdin: {
      write: (line) => {
        const { id, method, params } = JSON.parse(line) as { id?: number; method: string; params: Record<string, unknown> };
        if (id === undefined) return;
        calls.push({ method, params });
        const result = method.startsWith("thread/") ? { thread: { id: "thread-1" } } : method === "turn/start" ? { turn: { id: "turn-1" } } : {};
        say({ id, result });
      },
      end: () => {},
    },
    stdout,
    kill: () => exited(null),
    on: (event: string, cb: (arg: never) => void) => {
      if (event === "exit") exited = cb as typeof exited;
    },
  };
  return {
    proc,
    turns: () => calls.filter((c) => c.method === "turn/start"),
    opened: () => calls.filter((c) => /^thread\/(start|resume)$/.test(c.method)).map((c) => [c.method, c.params.threadId]),
    exit: (code: number) => exited(code),
    finishTurn: () => say({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [] } } }),
  };
}

let t: ScriptedBroker;
let servers: ReturnType<typeof appServer>[];
let providers: HarnessRegistry;
/** A chat that is being answered, with nothing on the wire that its server's end would reject. */
beforeEach(async () => {
  servers = [];
  const harness = new CodexHarness({
    runtime: { kind: "codex", source: "installed", available: true, path: "codex" },
    acquire: (opts) =>
      acquireCodexConnection({
        ...opts,
        spawnProcess: () => {
          const server = appServer();
          servers.push(server);
          return server.proc;
        },
      }),
  });
  providers = new HarnessRegistry({ providers: [{ harness, descriptor: CODEX_PROVIDER }] });
  t = await scriptedBroker({ harnesses: providers });
  t.broker.create(await t.store.saveChat({
    id: "c1", projectId: "p1", title: "T", modeId: "auto", effort: "medium", harness: "codex", worktrees: [], prs: [], createdAt: 1,
  } as unknown as Chat));
  await t.broker.sendMessage("c1", "one");
  await expect.poll(() => servers[0]?.turns().length).toBe(1);
  await expect.poll(async () => (await t.rows("c1")).some((r) => r.kind === "system")).toBe(true);
  expect(t.broker.getStatus("c1")).toBe("running");
});
afterEach(async () => {
  await t.dispose();
  await providers.dispose();
});

it("says why, stops showing the chat as running, and the next message continues the conversation on a new server", async () => {
  servers[0]!.exit(1);
  await expect.poll(() => t.broker.getStatus("c1")).toBe("error");
  await expect.poll(async () => (await t.rows("c1")).at(-1)).toMatchObject({
    kind: "notice", level: "error", text: "Session error: codex app-server exited (code 1)",
  });

  await t.broker.sendMessage("c1", "two");
  await expect.poll(() => servers[1]?.turns().length).toBe(1);
  expect(servers[1]!.opened()).toEqual([["thread/resume", "thread-1"]]);
  expect(servers[1]!.turns()[0]!.params.input).toMatchObject([{ type: "text", text: "two" }]);
  servers[1]!.finishTurn();
  await expect.poll(() => t.broker.getStatus("c1")).toBe("idle");
});

// `services.dispose()` switches the plugins off, and only then takes this snapshot for the next boot to resume from.
it("still counts as interrupted when a shutdown lets go of the provider first", async () => {
  await providers.unregister("codex");
  await new Promise((r) => setTimeout(r, 50));
  expect(t.broker.interruptionSnapshot()).toMatchObject([{ chatId: "c1", status: "running" }]);
  expect((await t.rows("c1")).filter((r) => r.kind === "notice")).toEqual([]);
});

// Codex's harness kills the shared server when its plugin goes, and tells no session.
it("ends with the reason when the provider is switched off, and says so once", async () => {
  const host = providerHost({
    bus: t.bus, broker: t.broker, harnesses: providers, goingDown: () => false,
    logins: { refresh: async () => undefined as never, forget: () => {} },
  });
  await host.unregister("codex");
  expect(t.broker.getStatus("c1")).toBe("error");
  await expect.poll(async () => (await t.rows("c1")).filter((r) => r.kind === "notice" || r.kind === "result")).toMatchObject([
    { kind: "notice", level: "error", text: expect.stringContaining("codex is not available") },
  ]);
});
