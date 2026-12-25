/** A Codex chat whose shared app-server dies while it answers: the real adapter under the real broker. */
import { afterEach, expect, it, vi } from "vitest";
import type { Chat } from "@dispatch/shared";
import { CODEX_PROVIDER } from "@dispatch/plugin-codex/descriptor";
import { CodexHarness, type CodexHarnessOpts } from "@dispatch/plugin-codex/harness";
import { HarnessRegistry } from "../../harness/index.js";
import { scriptedBroker, type ScriptedBroker } from "./scripted-harness.testkit.js";

// The default is a second, which these waits outlast on a machine that is busy.
vi.setConfig({ expect: { poll: { timeout: 10_000 } } });

let t: ScriptedBroker;
afterEach(() => t.dispose());

/** A connection to an app-server that starts what it is asked to, and finishes a turn when told. */
function connection() {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let closed: (why: Error) => void = () => {};
  let listener: (frame: unknown) => void = () => {};
  const conn = {
    onClose: (fn: typeof closed) => ((closed = fn), () => {}),
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method.startsWith("thread/")) return { thread: { id: "thread-1" } };
      return method === "turn/start" ? { turn: { id: "turn-1" } } : {};
    },
    onGlobal: () => () => {},
    onRequest: () => () => {},
    onThread: (_id: string, fn: typeof listener) => ((listener = fn), () => {}),
  };
  return {
    conn,
    turns: () => calls.filter((c) => c.method === "turn/start"),
    opened: () => calls.filter((c) => /^thread\/(start|resume)$/.test(c.method)).map((c) => [c.method, c.params.threadId]),
    die: (why: string) => closed(new Error(why)),
    finishTurn: () => listener({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed", items: [] } } }),
  };
}

it("says why, stops showing the chat as running, and the next message continues the conversation on a new server", async () => {
  const servers: ReturnType<typeof connection>[] = [];
  const harness = new CodexHarness({
    runtime: { kind: "codex", source: "installed", available: true, path: "codex" },
    acquire: (() => {
      const server = connection();
      servers.push(server);
      return { conn: server.conn, release: () => {} };
    }) as unknown as CodexHarnessOpts["acquire"],
  });
  t = await scriptedBroker({ harnesses: new HarnessRegistry({ providers: [{ harness, descriptor: CODEX_PROVIDER }] }) });
  t.broker.create(await t.store.saveChat({
    id: "c1", projectId: "p1", title: "T", modeId: "auto", effort: "medium", harness: "codex", worktrees: [], prs: [], createdAt: 1,
  } as unknown as Chat));
  await t.broker.sendMessage("c1", "one");
  await expect.poll(() => servers[0]?.turns().length).toBe(1);
  await expect.poll(async () => (await t.store.getChat("c1"))!.sessionId).toBe("thread-1");
  expect(t.broker.getStatus("c1")).toBe("running");

  servers[0]!.die("codex app-server exited (code 1)");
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
