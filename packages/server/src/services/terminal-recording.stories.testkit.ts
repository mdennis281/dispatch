/**
 * Test-only: what happens in each recording of `terminal-recording.test.ts`.
 *
 * A story goes one step at a time, and each step settles before the next. Two
 * calls that must overlap are therefore written as a call whose answer is held
 * back (`HOLD`, or a shell that has not finished) and then the other one.
 */
import type { TerminalBackendResolution } from "./terminal.js";
import { HOLD, T0, type Rig, type RigOptions, type Story } from "./terminal-recording.testkit.js";

const DAY = 24 * 60 * 60_000;

/** A service whose chat runs on the fake machine "box". */
function onBox(
  r: Rig,
  backend: Parameters<Rig["backend"]>[0] = {},
  res: Partial<TerminalBackendResolution> = {},
  opts: RigOptions = {},
): void {
  r.open({ backends: 1, ...opts });
  r.resolution = { requested: "box", backend: r.backend(backend), ...res };
}

/** Rows a previous process left behind, one of them long ago. */
function leaveRows(r: Rig): void {
  const row = (chatId: string, name: string, at: number, projectId?: string) => {
    const id = `${chatId}::${name}`;
    r.rows.records.set(id, {
      id, logId: `log-${name}`, chatId, projectId, name, cwd: `/left/${name}`, origin: "agent", lastCommand: `make ${name}`,
      lastExitCode: 0, createdAt: at, updatedAt: at, lastActivityAt: at, lines: 3, bytes: 30,
    });
    r.rows.lines.set(`log-${name}`, [
      { stream: "command", chunk: `make ${name}`, ts: at },
      { stream: "stdout", chunk: "compiling", ts: at + 1 },
      { stream: "stderr", chunk: "a warning", ts: at + 2 },
    ]);
  };
  row("c1", "main", T0 - DAY, "p1");
  row("c1", "old", T0 - 30 * DAY);
  row("c2", "other", T0 - 2 * DAY, "p2");
}

export const STORIES: Record<string, Record<string, Story>> = {
  commands: {
    "a command, then another in the same shell": async (r) => {
      r.open();
      await r.run("build", { projectId: "p1", origin: "agent" });
      await r.out("compiling\n");
      await r.err("a warning\n");
      await r.done(0, { cwd: "/work/sub" });
      await r.run("test it", { cwd: "/elsewhere" });
      await r.out("1 failed\n");
      await r.done(3, { cwd: "/work/sub" });
      await r.call("list");
    },
    "a command that says nothing, and a probe that carries no exit code": async (r) => {
      r.open();
      await r.run("true");
      await r.done(0);
      await r.run("odd");
      await r.done("", { cwd: "" });
      await r.run("a|b");
      await r.done(0, { cwd: "/with|a|pipe  " });
    },
    "output that arrives in pieces": async (r) => {
      r.open();
      await r.run("build");
      await r.out("com");
      await r.out("piling\r\nlink");
      await r.err("half a warn");
      await r.out("ing\nno newline before the probe:");
      await r.done(0);
      await r.out("printed after the end\n");
      await r.err("ing\n");
      await r.run("next", { cwd: undefined });
      await r.out("CMTERMSENTINEL_");
      await r.out("id3|7|Fal");
      await r.out("se|/split\n");
    },
    "a name with spaces, and no name": async (r) => {
      r.open();
      await r.run("one", { name: "  " });
      await r.done();
      await r.run("two", { name: " main " });
      await r.done();
      await r.call("create", "c1", " ", "/work");
      await r.call("tail", "c1", "");
    },
    "no folder given": async (r) => {
      r.open();
      await r.run("pwd", { cwd: undefined });
      await r.done(0);
    },
    "two commands at once": async (r) => {
      r.open();
      await r.run("first");
      await r.run("second");
      await r.out("from the first\n");
      await r.done(0);
      await r.out("from the second\n");
      await r.done(1);
    },
    "a PowerShell": async (r) => {
      r.open({ flavour: "powershell" });
      await r.run("Get-Location");
      await r.out("C:\\work\r\n");
      await r.done(0, { cwd: "C:\\work" });
      await r.run("npm run dev", { background: true });
      await r.done(1, { cwd: "C:\\work" });
      await r.run("echo it's");
      await r.done(0, { cwd: "C:\\work" });
    },
    "quotes and several lines": async (r) => {
      r.open();
      await r.run("echo 'it'\\''s'\nls # done");
      await r.done(0);
      await r.run("echo 'served'", { background: true });
      await r.done(0);
    },
    "nothing injected": async (r) => {
      r.open({ defaults: true, flushIntervalMs: undefined, envFor: () => ({ SSH_AUTH_SOCK: "/tmp/agent" }) });
      await r.run("build");
      await r.out("ok\n");
      await r.done(0);
      await r.wait(1000);
      await r.call("kill", "c1::main");
    },
    "the chat's environment": async (r) => {
      const envs: Record<string, Record<string, string>> = { c1: { SSH_AUTH_SOCK: "/tmp/agent" }, c2: {} };
      r.open({ envFor: (chatId) => envs[chatId] });
      for (const chatId of ["c1", "c2", "c3"]) await r.call("create", chatId, "main", "/work", { projectId: "p1" });
    },
    "more shells than a chat may have": async (r) => {
      r.open({ maxPerChat: 2 });
      await r.call("create", "c1", "a", "/work");
      await r.run("one", { name: "b" });
      await r.done();
      await r.run("two", { name: "c" });
      await r.call("create", "c1", "c", "/work", { origin: "agent" });
      await r.call("create", "c1", "a", "/work");
      await r.run("still fine", { name: "a" });
      await r.done(0, { shell: 1 });
      await r.call("create", "c2", "a", "/work");
      await r.exit(undefined, 1);
      await r.run("in its place", { name: "c" });
      await r.done();
      await r.run("back again", { name: "a" });
      await r.call("create", "c1", "a", "/work");
    },
    "limits that make no sense": async (r) => {
      r.open({ maxPerChat: 0, scrollbackCap: 0, retentionMs: 0, flushIntervalMs: 0, stallPauseMaxMs: -1 });
      await r.run("build", { timeoutMs: -5 });
      await r.out("one\ntwo\n");
      await r.wait(100);
      await r.stall();
      await r.wait(0);
      await r.done(0);
      await r.run("second", { name: "other" });
      await r.call("scrollback", "c1::main");
      await r.call("sweep", T0 + 60_050);
    },
    "opened by a person": async (r) => {
      r.open({ pids: true });
      await r.call("create", "c1", "shell", "/work", { projectId: "p1" });
      await r.call("create", "c1", "shell", "/work");
      await r.run("ls", { name: "shell" });
      await r.done();
      await r.exit();
      await r.call("create", "c1", "shell", "/work", { origin: "agent" });
    },
  },

  "how much output is kept": {
    "a command that prints more than a result keeps": async (r) => {
      r.open();
      await r.run("cat big");
      await r.out(`${"a".repeat(200 * 1024)}\n`);
      await r.out(`${"b".repeat(600 * 1024)}\n${"c".repeat(700 * 1024)}\n`);
      await r.out("the end\n");
      await r.done(0);
    },
    "a line that never ends": async (r) => {
      r.open();
      await r.run("progress");
      await r.out("x".repeat(1024 * 1024 + 50));
      await r.out("y\n");
      await r.done(0);
      await r.out("z".repeat(70 * 1024));
      await r.err("e".repeat(70 * 1024));
    },
    "a background command that prints for days": async (r) => {
      r.open({ scrollbackCap: 5 });
      await r.run("serve", { background: true });
      await r.out("w".repeat(70 * 1024));
      await r.out(`\n${Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n")}\n`);
      await r.call("tail", "c1", "main", 100);
      await r.call("scrollback", "c1::main");
      await r.done(0);
    },
  },

  "timeouts and interrupts": {
    "a command that takes too long": async (r) => {
      r.open();
      await r.run("sleep", { timeoutMs: 5000 });
      await r.out("started\n");
      await r.wait(4999);
      await r.wait(1);
      await r.out("still going\n");
      await r.run("next");
      await r.out("late\n");
      await r.done(0, { nth: 1 });
      await r.done(0, { nth: 2 });
    },
    "the default timeout": async (r) => {
      r.open();
      await r.run("sleep", { timeoutMs: 0 });
      await r.wait(599_999);
      await r.wait(1);
    },
    "a command behind one that takes too long": async (r) => {
      r.open();
      await r.run("sleep", { timeoutMs: 1000 });
      await r.run("next", { timeoutMs: 1000 });
      await r.wait(1000);
      await r.wait(1000);
    },
    "an interrupted command": async (r) => {
      r.open();
      const stop = new AbortController();
      await r.run("build", { signal: stop.signal });
      await r.out("half\n");
      await r.step("the session is interrupted", () => stop.abort());
      await r.run("after", { signal: stop.signal });
      await r.run("again");
      await r.done(0);
    },
    "interrupted while it waits its turn": async (r) => {
      r.open();
      const stop = new AbortController();
      await r.run("first");
      await r.run("second", { signal: stop.signal });
      await r.step("the session is interrupted", () => stop.abort());
      await r.done(0);
    },
    "a signal that never fires": async (r) => {
      r.open();
      const stop = new AbortController();
      await r.run("build", { signal: stop.signal });
      await r.done(0);
      await r.step("the session is interrupted", () => stop.abort());
    },
  },

  "background commands": {
    "a server that stops by itself": async (r) => {
      r.open({ pids: true });
      await r.run("serve", { background: true, signal: new AbortController().signal, timeoutMs: 10 });
      await r.out("listening\n");
      await r.wait(60_000);
      await r.call("backgroundOf", "c1", " main ");
      await r.run("something else");
      await r.call("tail", "c1", "main", 1);
      await r.done(2);
      await r.call("backgroundOf", "c1", "main");
      await r.run("something else");
      await r.done(0);
    },
    "one that nobody wants to hear about": async (r) => {
      r.open();
      await r.run("serve", { background: true, notifyOnExit: false });
      await r.done(0);
    },
    "a command that was already waiting when it started": async (r) => {
      r.open();
      await r.run("first");
      await r.run("serve", { background: true });
      await r.run("third");
      await r.done(0);
      await r.done(0);
    },
    "waiting for the end": async (r) => {
      r.open();
      const stop = new AbortController();
      await r.call("waitForBackground", "c1", "main");
      await r.run("bake", { background: true });
      await r.call("waitForBackground", "c1", " main ");
      await r.call("waitForBackground", "c1", "main", stop.signal);
      await r.call("waitForBackground", "c1", "main", new AbortController().signal);
      await r.step("one of them gives up", () => stop.abort());
      await r.call("waitForBackground", "c1", "main", stop.signal);
      await r.out("baked\n");
      await r.done(0);
      await r.call("waitForBackground", "c1", "main");
    },
    "its shell dies under it": async (r) => {
      r.open();
      await r.run("bake", { background: true });
      await r.call("waitForBackground", "c1", "main");
      await r.out("half baked\n");
      await r.exit();
    },
    "its terminal is closed": async (r) => {
      r.open({ pids: true, killTree: HOLD });
      await r.run("bake", { background: true });
      await r.call("waitForBackground", "c1", "main");
      await r.call("kill", "c1::main");
      await r.run("bake again", { background: true });
      await r.call("waitForBackground", "c1", "main");
      await r.answer("killTree");
      await r.done(0);
    },
    "listening, and no longer": async (r) => {
      r.open();
      await r.call("onBackgroundEnd", () => {});
      await r.step("stops listening", () => r.undo());
      await r.call("onRun", () => {});
      await r.step("stops listening", () => r.undo());
      await r.run("bake", { background: true });
      await r.done(0);
    },
  },

  "a shell that ends": {
    "between commands": async (r) => {
      r.open();
      await r.run("one");
      await r.done(0, { cwd: "/work/sub" });
      await r.exit("SIGTERM");
      await r.exit();
      await r.run("two");
      await r.done(0);
      await r.run("three");
      await r.done(0);
    },
    "under a command": async (r) => {
      r.open();
      await r.run("exit 1");
      await r.run("queued behind it");
      await r.out("bye\n");
      await r.exit();
    },
    "with an error": async (r) => {
      r.open();
      await r.run("one");
      await r.fail("error", "ENOENT");
      await r.exit();
      await r.run("two");
      await r.fail("stdin error", "EPIPE");
      await r.err("a last word\n");
    },
    "and comes back in another folder": async (r) => {
      r.open();
      await r.run("one", { projectId: "p1" });
      await r.done(0);
      await r.exit();
      await r.run("two", { cwd: "/other", projectId: undefined });
      await r.done(0, { cwd: "/other" });
    },
  },

  "closing terminals": {
    "one of two": async (r) => {
      r.open({ pids: true });
      await r.run("a", { name: "a" });
      await r.done(0);
      await r.run("b", { name: "b" });
      await r.call("kill", "c1::a");
      await r.call("kill", "c1::a");
      await r.call("killAndWait", "c1::b");
      await r.call("killAndWait", "nobody");
      await r.call("catalog", { scope: "all" });
      await r.call("flush");
    },
    "what it prints on its way out": async (r) => {
      r.open({ pids: true, killTree: HOLD });
      await r.run("serve", { background: true });
      await r.call("killAndWait", "c1::main");
      await r.out("shutting down\n");
      await r.call("flush");
      await r.answer("killTree");
      await r.call("scrollback", "c1::main");
      await r.call("tail", "c1", "main");
    },
    "a tree-kill that fails": async (r) => {
      r.open({ pids: true, killTree: HOLD, survivesKill: true });
      await r.run("serve", { background: true });
      await r.call("killAndWait", "c1::main");
      await r.answer("killTree", new Error("access denied"));
      await r.exit();
    },
    "a whole chat": async (r) => {
      r.open({ pids: true });
      await r.call("create", "c1", "a", "/work");
      await r.call("create", "c2", "a", "/work");
      await r.call("create", "c1", "b", "/work");
      await r.call("killChat", "c1");
      await r.call("killChat", "c1");
      await r.call("list");
    },
    "the ones a filter shows": async (r) => {
      leaveRows(r);
      r.open({ pids: true });
      await r.call("reconcile");
      await r.call("create", "c1", "a", "/work");
      await r.run("serve", { name: "b", background: true });
      await r.call("create", "c2", "a", "/work");
      await r.call("killMatching", { scope: "chat" });
      await r.call("killMatching", { scope: "chat", chatId: "c1", active: true });
      await r.call("killMatching", { scope: "all" });
    },
    "and forgetting it": async (r) => {
      leaveRows(r);
      r.open({ pids: true });
      await r.call("reconcile");
      await r.run("build");
      await r.done(0);
      await r.call("purge", "c1::main");
      await r.call("purge", "c1::old");
      await r.call("purge", "nobody");
      await r.call("flush");
      await r.call("catalog", { scope: "all" });
    },
    "everything, waiting for it": async (r) => {
      r.open({ pids: true, killTree: HOLD, flushIntervalMs: 1000 });
      await r.run("serve", { background: true });
      await r.out("listening\n");
      await r.call("create", "c2", "a", "/work");
      await r.call("reap");
      await r.out("port taken\n", 1);
      await r.answer("killTree");
      await r.answer("killTree");
      await r.call("reap");
    },
    "everything, without waiting": async (r) => {
      r.open({ pids: true, flushIntervalMs: 1000 });
      await r.run("serve", { background: true });
      await r.out("listening\n");
      await r.call("create", "c2", "a", "/work");
      await r.call("dispose");
      await r.run("after the end");
    },
  },

  "rows and transcripts": {
    "written behind": async (r) => {
      r.open({ flushIntervalMs: 1000 });
      await r.run("build");
      await r.out("one\ntwo\n");
      await r.wait(1000);
      await r.out("three\n");
      await r.wait(999);
      await r.wait(1);
      await r.done(0);
      await r.wait(1000);
      await r.wait(1000);
      await r.call("flush");
    },
    "after a restart": async (r) => {
      leaveRows(r);
      r.open();
      await r.call("reconcile");
      await r.call("scrollback", "c1::main");
      await r.call("scrollback", "c1::main", { tail: 1, stream: "stdout" });
      await r.call("scrollback", "nobody");
      await r.call("tail", "c1", "main", 1);
      await r.call("tail", "c1", "nobody");
      await r.run("build");
      await r.done(0);
      await r.call("flush");
      await r.call("scrollback", "c1::main");
      r.open();
      await r.call("reconcile");
      await r.call("list");
    },
    "while a shell of that name is open": async (r) => {
      leaveRows(r);
      r.open();
      await r.run("build");
      await r.call("reconcile");
      await r.call("catalog", { scope: "all" });
      await r.done(0);
    },
    "the clean-up": async (r) => {
      leaveRows(r);
      r.rows.lines.set("log-other", [{ stream: "stdout", chunk: "ancient", ts: T0 - 9 * DAY }, { stream: "stdout", chunk: "recent", ts: T0 - DAY }]);
      r.open({ retentionMs: 7 * DAY });
      await r.call("reconcile");
      await r.call("sweep");
      await r.call("catalog", { scope: "all" });
      await r.call("sweep", T0 + 5 * DAY);
    },
    "the clean-up leaves a shell that is open": async (r) => {
      r.open({ retentionMs: 60_000 });
      await r.run("build");
      await r.out("one\ntwo\n");
      await r.done(0);
      await r.call("flush");
      await r.call("sweep", T0 + 60_004);
      await r.call("sweep", T0 + DAY);
      await r.out("three\n");
      await r.call("flush");
    },
  },

  "finding terminals": {
    "lists and filters": async (r) => {
      leaveRows(r);
      r.open({ pids: true });
      await r.call("reconcile");
      await r.run("Serve it", { name: "web", background: true, projectId: "p1" });
      await r.call("create", "c1", "idle", "/work", { projectId: "p1" });
      await r.run("build", { name: "busy", chatId: "c2", projectId: "p2" });
      await r.call("list");
      await r.call("listChat", "c1");
      await r.call("listChat", "nobody");
      await r.call("catalog", { scope: "chat", chatId: "c1" });
      await r.call("catalog", { scope: "project", projectId: "p2", sort: "name" });
      await r.call("catalog", { scope: "all", active: true });
      await r.call("catalog", { scope: "all", archived: true, sort: "created", order: "asc" });
      await r.call("catalog", { scope: "all", origin: "ui" });
      await r.call("catalog", { scope: "all", q: "serve", limit: 1 });
      await r.call("catalog", { scope: "all", since: T0 });
      await r.call("catalog", { scope: "all", unmerged: true });
      await r.call("livePids");
    },
    "shells with nothing to do": async (r) => {
      r.open({ pids: true });
      await r.call("create", "c1", "idle", "/work");
      await r.run("build", { name: "busy" });
      await r.run("serve", { name: "web", background: true });
      await r.call("idleShells", T0 + DAY);
      await r.call("idleShells", T0);
      await r.done(0, { shell: 2 });
      await r.exit(undefined, 1);
      await r.call("idleShells", T0 + DAY);
      await r.call("livePids");
    },
    "the end of what it printed": async (r) => {
      r.open({ scrollbackCap: 4 });
      await r.run("build");
      await r.out("one\ntwo Error\n");
      await r.err("three error\n");
      await r.out("four\n");
      await r.call("tail", "c1", "main");
      await r.call("tail", "c1", "main", 1);
      await r.call("tail", "c1", "main", 0);
      await r.call("tail", "c1", "main", 50, { q: "ERROR", stream: "stderr" });
      await r.call("tail", "c1", "main", 50, { since: T0 + 14 });
      await r.call("scrollback", "c1::main", { tail: 2 });
      await r.call("scrollback", "c1::main", { tail: 0, q: "o" });
    },
  },

  "a plugin's machine": {
    "a command that waits for it": async (r) => {
      onBox(r, {}, { note: "Your code is over there.", label: "Renamed box", repoPath: "/repo", worktreePath: "/wt", branch: "feat/x" });
      r.resolution = HOLD;
      await r.run("build", { projectId: "p1" });
      await r.run("test");
      r.spawnAnswer = HOLD;
      await r.answer("resolve", { requested: "box", backend: r.backend(), note: "Your code is over there.", label: "Renamed box", repoPath: "/repo", worktreePath: "/wt", branch: "feat/x" });
      await r.answer("spawn", r.remote("/srv/repo"));
      await r.done(0, { cwd: "/srv/repo" });
      await r.done(0, { cwd: "/srv/repo" });
      await r.call("livePids");
      await r.call("kill", "c1::main");
    },
    "one that speaks PowerShell, on a machine that does not": async (r) => {
      onBox(r, { shell: "powershell", spawnTimeoutMs: 1 });
      await r.run("dir");
      await r.done(0);
    },
    "a chat that runs here after all": async (r) => {
      r.open({ backends: 1 });
      await r.run("build", { projectId: "p1" });
      await r.done(0);
    },
    "no machines registered": async (r) => {
      r.open({ backends: 0 });
      await r.run("build");
      await r.done(0);
      await r.run("named", { name: "other", location: "box" });
      await r.done(0);
    },
    "a source that cannot tell whether to ask": async (r) => {
      r.open({ backends: 1, plainSource: true });
      await r.call("create", "c1", "main", "/work", { projectId: "p1" });
      r.open({ backends: 0, plainSource: true });
      await r.call("create", "c1", "main", "/work");
    },
    "a location named by the agent": async (r) => {
      onBox(r);
      await r.run("build", { location: "box" });
      await r.done(0);
      await r.run("same place", { location: "box" });
      await r.done(0);
      await r.run("elsewhere", { location: "local" });
      await r.run("here", { name: "here", location: "local" });
      await r.done(0);
      await r.run("elsewhere", { name: "here", location: "box" });
      await r.run("anywhere", { name: "here", location: "" });
      await r.done(0);
    },
    "a location that is only known once it has connected": async (r) => {
      onBox(r);
      r.resolution = HOLD;
      await r.run("build");
      await r.run("elsewhere", { location: "local" });
      await r.answer("resolve", { requested: "box", backend: r.backend() });
      await r.done(0);
    },
    "it hands back no shell": async (r) => {
      onBox(r);
      r.spawnAnswer = "nothing";
      await r.run("build");
      await r.done(0);
    },
    "it fails, and the shell runs here instead": async (r) => {
      onBox(r, {}, { note: "never said" });
      r.spawnAnswer = new Error("the hypervisor is down");
      await r.run("build");
      await r.done(0);
      await r.run("again", { location: "box" });
      await r.done(0);
      await r.run("elsewhere", { location: "local" });
      await r.call("runs", { backend: "local" });
    },
    "it fails, and refuses to run here": async (r) => {
      onBox(r, { fallback: "refuse" });
      r.spawnAnswer = new Error("the hypervisor is down");
      await r.run("rm -rf build");
      await r.run("rm -rf build");
      r.spawnAnswer = {};
      await r.run("rm -rf build");
      await r.done(0);
    },
    "it fails, and what is decided elsewhere wins": async (r) => {
      onBox(r, { fallback: "local" }, { fallback: "refuse" });
      r.spawnAnswer = new Error("the hypervisor is down");
      await r.run("rm -rf build");
      await r.run("queued");
    },
    "it takes too long": async (r) => {
      onBox(r, { spawnTimeoutMs: 5000 });
      r.spawnAnswer = HOLD;
      await r.run("build");
      await r.wait(5000);
      await r.answer("spawn", r.remote());
      await r.done(0, { shell: 1 });
      await r.done(0, { shell: 2 });
    },
    "it takes too long, by default": async (r) => {
      onBox(r, { fallback: "refuse" });
      r.spawnAnswer = HOLD;
      await r.run("build");
      await r.wait(119_999);
      await r.wait(1);
      await r.answer("spawn", new Error("too late to matter"));
    },
    "the longest it may ask for": async (r) => {
      onBox(r, { spawnTimeoutMs: 9e9, runHookTimeoutMs: 9e9, before: undefined });
      r.spawnAnswer = HOLD;
      await r.run("build");
      await r.answer("spawn", r.remote());
      await r.done(0);
    },
    "it is offline": async (r) => {
      onBox(r);
      r.resolution = { requested: "box", offline: "asleep", label: "Test box", fallback: "refuse" };
      await r.run("build");
      r.resolution = { requested: "box", offline: "asleep" };
      await r.run("build");
      await r.done(0);
    },
    "it is not installed": async (r) => {
      onBox(r);
      r.resolution = { requested: "box", missing: true };
      await r.run("build", { name: "a" });
      r.resolution = { requested: "box", missing: true, label: "Test box", fallback: "refuse" };
      await r.run("build", { name: "b" });
      r.resolution = { requested: "other/new", missing: true, unreadable: true, fallback: "refuse" };
      await r.run("build", { name: "c" });
    },
    "nobody can say where the chat runs": async (r) => {
      onBox(r);
      r.resolution = new Error("chat.json is damaged");
      await r.run("rm -rf build");
      await r.run("rm -rf build", { name: "named", location: "box" });
      await r.run("still here", { name: "here", location: "local" });
      await r.done(0);
      r.resolution = { requested: "local" };
      await r.run("rm -rf build");
      await r.done(0);
    },
    "closed before it is known where it runs": async (r) => {
      onBox(r);
      r.resolution = HOLD;
      await r.run("build");
      await r.call("kill", "c1::main");
      await r.answer("resolve", { requested: "box", backend: r.backend() });
      await r.run("build", { name: "other" });
      await r.call("kill", "c1::other");
      await r.answer("resolve", new Error("chat.json is damaged"));
    },
    "closed while it starts": async (r) => {
      onBox(r);
      r.spawnAnswer = HOLD;
      await r.run("build");
      await r.call("kill", "c1::main");
      await r.answer("spawn", r.remote());
    },
    "its plugin is switched off while it starts": async (r) => {
      onBox(r);
      r.spawnAnswer = HOLD;
      await r.run("build");
      await r.call("detachBackend", "other");
      await r.call("detachBackend", "box");
      await r.answer("spawn", r.remote());
      r.resolution = { requested: "local" };
      await r.run("build");
      await r.done(0);
    },
    "its plugin is switched off under a command": async (r) => {
      onBox(r);
      await r.run("build");
      await r.run("idle", { name: "idle" });
      await r.done(0);
      await r.exit(undefined, 2);
      await r.call("detachBackend", "box", "the plugin was updated");
      await r.run("build");
      await r.done(0);
    },
    "it goes offline while it starts": async (r) => {
      onBox(r);
      r.spawnAnswer = HOLD;
      await r.run("build");
      await r.call("backendChanged", "box", { label: "Renamed box", status: { state: "offline", detail: "no route" } });
      await r.answer("spawn", r.remote());
      await r.done(0, { shell: 1 });
    },
    "it is renamed, and goes offline under a shell": async (r) => {
      onBox(r);
      await r.run("build");
      await r.call("backendChanged", "other", { label: "Not this one" });
      await r.call("backendChanged", "box", { label: "Test box", status: { state: "degraded" } });
      await r.call("backendChanged", "box", { label: "Renamed box" });
      await r.call("backendChanged", "box", { label: "Renamed box", status: { state: "offline" } });
      await r.done(0);
      await r.exit();
      await r.call("backendChanged", "box", { label: "Too late" });
    },
    "it drops the connection under a command": async (r) => {
      onBox(r);
      await r.run("migrate");
      await r.exit({ kind: "transport-lost", detail: " reset by peer " });
      await r.run("next");
      await r.done(0);
      await r.fail("error", "socket hang up");
      await r.exit({ kind: "killed" });
      await r.run("next");
      await r.fail("stdin error", "");
    },
    "it stops the shell under a command": async (r) => {
      onBox(r);
      await r.run("migrate", { background: true });
      await r.exit({ kind: "killed", detail: "out of memory" });
      await r.run("exit 3");
      await r.exit({ kind: "exited", detail: "code 3" });
      await r.run("odd");
      await r.exit({ kind: "something else" });
      await r.exit({ kind: "killed", detail: 7 });
      await r.run("next");
    },
  },

  "a machine that stops answering": {
    "and answers again": async (r) => {
      onBox(r);
      await r.run("build", { timeoutMs: 10_000 });
      await r.wait(4000);
      await r.stall({ detail: "no reply for 30s" });
      await r.wait(60_000);
      await r.stall({ detail: " still nothing " });
      await r.stall();
      await r.resume();
      await r.resume();
      await r.wait(5999);
      await r.stall();
      await r.resume();
      await r.out("built\n");
      await r.wait(1);
      await r.done(0);
    },
    "and the command finishes": async (r) => {
      onBox(r);
      await r.run("build", { timeoutMs: 10_000 });
      await r.stall();
      await r.wait(3000);
      await r.done(0);
      await r.resume();
    },
    "and never answers": async (r) => {
      onBox(r, {}, {}, { stallPauseMaxMs: 20_000 });
      await r.run("build", { timeoutMs: 10_000 });
      await r.stall();
      await r.wait(20_000);
      await r.resume();
      await r.stall();
      await r.wait(10_000);
    },
    "before the command": async (r) => {
      onBox(r);
      await r.call("create", "c1", "main", "/work");
      await r.stall({ detail: "asleep" });
      await r.run("build", { timeoutMs: 1000 });
      await r.wait(5000);
      await r.resume();
      await r.wait(1000);
    },
    "and then the shell ends": async (r) => {
      onBox(r);
      await r.run("build", { background: true });
      await r.stall();
      await r.exit({ kind: "transport-lost" });
      await r.stall();
      await r.resume();
    },
    "a local shell never says so, and is believed if it does": async (r) => {
      r.open();
      await r.run("build", { timeoutMs: 1000 });
      await r.stall({ detail: 5 });
      await r.wait(3000);
      await r.resume();
      await r.done(0);
    },
  },

  "a machine that prepares each command": {
    "and tidies up after it": async (r) => {
      onBox(r, { before: HOLD, after: HOLD });
      await r.run("build", { projectId: "p1", timeoutMs: 1000 });
      await r.wait(5000);
      await r.call("runs", { chatId: "c1", projectId: "p1", backend: "box" });
      await r.answer("beforeRun", { notices: ["synced 3 files", "", 7, "  and one more \n"] });
      await r.out("built\n");
      await r.done(2, { cwd: "/srv" });
      await r.call("runs");
      await r.run("next");
      await r.answer("afterRun", { notices: ["brought 1 file back"] });
      await r.answer("beforeRun");
      await r.done(0);
      await r.answer("afterRun", "nothing to say");
    },
    "with nothing to do afterwards": async (r) => {
      onBox(r, { before: { notices: "not a list" } });
      await r.run("build");
      await r.done(0);
      await r.run("serve", { background: true });
      await r.done(0);
      await r.run("slow", { timeoutMs: 1000 });
      await r.wait(1000);
    },
    "with nothing to do before": async (r) => {
      onBox(r, { after: undefined });
      await r.run("build");
      await r.done(0);
      await r.run("serve", { background: true });
      await r.done(0);
    },
    "and refuses": async (r) => {
      onBox(r, { before: { refuse: " the tree is dirty ", notices: ["looked at 2 files"] }, after: undefined });
      await r.run("build");
      await r.run("build", { background: true });
      r.resolution = { requested: "box", backend: r.backend({ before: { refuse: "  " } }) };
      await r.run("build", { name: "other" });
    },
    "and breaks": async (r) => {
      onBox(r, { before: new Error("no space left"), after: undefined });
      await r.run("build");
      r.resolution = { requested: "box", backend: r.backend({ after: new Error("no space left") }) };
      await r.run("build", { name: "other" });
      await r.done(0);
    },
    "and takes too long": async (r) => {
      onBox(r, { before: HOLD, after: HOLD, runHookTimeoutMs: 5000 });
      await r.run("build");
      await r.wait(5000);
      await r.run("build");
      await r.answer("beforeRun");
      await r.answer("beforeRun");
      await r.done(0);
      await r.wait(5000);
      await r.answer("afterRun", { notices: ["too late"] });
    },
    "when the session is interrupted": async (r) => {
      onBox(r, { before: HOLD, after: HOLD });
      const first = new AbortController();
      const second = new AbortController();
      const third = new AbortController();
      await r.run("one", { signal: first.signal });
      await r.step("interrupted while it prepares", () => first.abort());
      await r.answer("beforeRun");
      await r.run("two", { signal: second.signal });
      await r.answer("beforeRun");
      await r.step("interrupted while it runs", () => second.abort());
      await r.run("three", { signal: third.signal });
      await r.answer("afterRun", { notices: ["brought back late"] });
      await r.answer("beforeRun");
      await r.done(0);
      await r.step("interrupted while it tidies up", () => third.abort());
      await r.answer("afterRun");
      await r.run("four", { signal: first.signal });
    },
    "when the command takes too long": async (r) => {
      onBox(r, { before: undefined, after: HOLD });
      await r.run("build", { timeoutMs: 1000 });
      await r.wait(1000);
      await r.answer("afterRun", { notices: ["it may still be running"] });
      await r.done(0);
    },
    "for a command in the background": async (r) => {
      onBox(r, { before: HOLD, after: HOLD });
      await r.run("bake", { background: true });
      await r.answer("beforeRun", { notices: ["synced"] });
      await r.call("runs");
      await r.done(0);
      await r.run("next");
      await r.answer("beforeRun");
      await r.done(0);
      await r.answer("afterRun", { notices: ["brought the cake back"] });
      await r.answer("afterRun");
    },
    "and the terminal is closed while it prepares": async (r) => {
      onBox(r, { before: HOLD, after: HOLD });
      await r.run("build");
      await r.call("kill", "c1::main");
      await r.answer("beforeRun");
    },
    "and the terminal is closed while it tidies up": async (r) => {
      onBox(r, { before: undefined, after: HOLD });
      await r.run("build");
      await r.done(0);
      await r.call("kill", "c1::main");
      await r.call("runs");
      await r.answer("afterRun", { notices: ["brought back"] });
    },
    "and the shell ends": async (r) => {
      onBox(r, { before: HOLD, after: HOLD });
      await r.run("build");
      await r.exit({ kind: "transport-lost" });
      await r.answer("beforeRun");
      await r.run("build");
      await r.answer("beforeRun");
      await r.exit({ kind: "killed", detail: "rebooted" });
      await r.answer("afterRun", { notices: ["nothing came back"] });
    },
    "but not for a shell that runs here instead": async (r) => {
      onBox(r, { before: undefined, after: undefined });
      r.spawnAnswer = new Error("the hypervisor is down");
      await r.run("build");
      await r.done(0);
    },
    "and stops answering": async (r) => {
      onBox(r, { before: { notices: ["synced"] }, after: { notices: ["brought back"] } });
      await r.run("build", { timeoutMs: 1000 });
      await r.stall();
      await r.wait(2000);
      await r.resume();
      await r.done(0);
    },
  },
};
