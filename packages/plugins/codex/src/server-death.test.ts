/**
 * One app-server serves every chat on an account. What those chats are told when it goes away, over the real
 * connection and a scripted process.
 */
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessEvent, HarnessSession, HarnessSessionSpec } from "@dispatch/shared";
import { CodexHarness } from "./index.js";
import { acquireCodexConnection, disposeSharedCodexConnection, type CodexProcess } from "./rpc.js";

/** An app-server that takes every request at once, and then says nothing: a turn it starts goes on until it dies. */
function appServer() {
  const stdout = new PassThrough();
  const asked: { method: string; params: Record<string, unknown> }[] = [];
  let onExit: (code: number | null) => void = () => {};
  let threads = 0;
  const answer = (method: string, params: Record<string, unknown>): unknown => {
    if (method === "thread/start") return { thread: { id: `thread-${++threads}` } };
    if (method === "thread/resume") return { thread: { id: params.threadId } };
    return method === "turn/start" ? { turn: { id: "turn-1" } } : {};
  };
  const kill = vi.fn();
  const proc: CodexProcess = {
    stdin: {
      write: (line) => {
        const frame = JSON.parse(line) as { id?: number; method: string; params: Record<string, unknown> };
        if (frame.id === undefined) return;
        asked.push(frame);
        stdout.write(JSON.stringify({ id: frame.id, result: answer(frame.method, frame.params) }) + "\n");
      },
      end: () => {},
    },
    stdout,
    kill,
    on: (event: string, cb: (arg: never) => void) => {
      if (event === "exit") onExit = cb as typeof onExit;
    },
  };
  return {
    proc, asked, kill,
    exit: (code: number | null) => onExit(code),
    closeOutput: () => void stdout.end(),
    finishTurn: (threadId: string) =>
      void stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId, turn: { id: "turn-1", status: "completed", items: [] } } }) + "\n"),
  };
}

let servers: ReturnType<typeof appServer>[];
let harness: CodexHarness;
beforeEach(() => {
  servers = [];
  harness = new CodexHarness({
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
});
afterEach(() => {
  vi.restoreAllMocks();
  disposeSharedCodexConnection();
});

/** A chat as the broker holds one: everything it hears is read at once, and its end is what it ended with. */
function chat(over: Partial<HarnessSessionSpec> = {}) {
  const session: HarnessSession = harness.createSession({
    permissionMode: "default", effort: "medium", systemPromptAppends: [], mcpServers: {}, skills: [], cwd: "/repo", ...over,
  });
  const heard: HarnessEvent[] = [];
  const state: { end: string } = { end: "still open" };
  void (async () => {
    for await (const event of session.events) heard.push(event);
  })().then(() => (state.end = "ended without a word"), (err: Error) => (state.end = err.message));
  return { session, heard, state };
}

const asked = (server: number, method: string) => servers[server]!.asked.filter((r) => r.method === method);

/** A chat whose turn is running, with nothing on the wire that its server's end would reject. */
async function answering(over?: Partial<HarnessSessionSpec>) {
  const c = chat(over);
  c.session.send({ text: "one" });
  await expect.poll(() => c.heard.map((e) => e.type)).toEqual(["init"]);
  await expect.poll(() => asked(0, "turn/start").length).toBeGreaterThan(0);
  await expect.poll(() => c.session.pending()).toBe(0);
  return c;
}

describe("a chat whose app-server goes away", () => {
  it.each<[string, () => void, string]>([
    ["exits", () => servers[0]!.exit(1), "codex app-server exited (code 1)"],
    ["closes its output and lives on", () => servers[0]!.closeOutput(), "codex app-server closed its output"],
  ])("in the middle of an answer ends with the reason, when it %s", async (_how, goes, reason) => {
    const c = await answering();
    goes();
    await expect.poll(() => c.state.end, { timeout: 4_000 }).toBe(reason);
    // The end says it all. A failed turn as well would put the same error in the transcript twice.
    expect(c.heard.map((e) => e.type)).toEqual(["init"]);
  });

  it("ends every chat on it, those at rest too, and is not leaked by any number of them", async () => {
    const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const chats: Awaited<ReturnType<typeof answering>>[] = [];
    for (let i = 0; i < 12; i++) chats.push(await answering());
    expect(servers).toHaveLength(1);
    servers[0]!.finishTurn("thread-1");
    await expect.poll(() => chats[0]!.heard.at(-1)?.type).toBe("turn-end");
    servers[0]!.exit(1);
    await expect.poll(() => new Set(chats.map((c) => c.state.end)), { timeout: 4_000 }).toEqual(new Set(["codex app-server exited (code 1)"]));
    expect(warned).not.toHaveBeenCalled();
  });

  it("says how it exited when its output closes first, as a process's may", async () => {
    const c = await answering();
    servers[0]!.closeOutput();
    await new Promise((r) => setTimeout(r, 20));
    servers[0]!.exit(3);
    await expect.poll(() => c.state.end, { timeout: 4_000 }).toBe("codex app-server exited (code 3)");
  });

  it("stops a server that can no longer answer, which nobody would hold any more", async () => {
    const c = await answering();
    servers[0]!.closeOutput();
    await expect.poll(() => c.state.end, { timeout: 4_000 }).not.toBe("still open");
    expect(servers[0]!.kill).toHaveBeenCalled();
  });

  it("leaves the next one a fresh server, on which the conversation goes on", async () => {
    const c = await answering();
    servers[0]!.exit(1);
    await expect.poll(() => c.state.end, { timeout: 4_000 }).not.toBe("still open");
    const next = chat({ resumeSessionId: "thread-1" });
    next.session.send({ text: "two" });
    await expect.poll(() => servers.length).toBe(2);
    await expect.poll(() => asked(1, "turn/start").length).toBe(1);
    expect(asked(1, "thread/resume")[0]!.params).toMatchObject({ threadId: "thread-1" });
    expect(next.state.end).toBe("still open");
  });

  // A shutdown lets go of the provider before it records which chats to resume, and one that has ended is not.
  it("says nothing when it was let go of on purpose, nor when its process then exits", async () => {
    const c = await answering();
    await harness.dispose();
    servers[0]!.exit(null);
    servers[0]!.closeOutput();
    await new Promise((r) => setTimeout(r, 50));
    expect(c.state.end).toBe("still open");
    expect(c.heard.map((e) => e.type)).toEqual(["init"]);
  });

  it("says nothing more to a chat that had already been stopped", async () => {
    const stopped = await answering();
    const other = await answering();
    await stopped.session.dispose();
    await expect.poll(() => stopped.state.end).toBe("ended without a word");
    servers[0]!.exit(1);
    await expect.poll(() => other.state.end, { timeout: 4_000 }).toBe("codex app-server exited (code 1)");
    expect(stopped.state.end).toBe("ended without a word");
  });
});
