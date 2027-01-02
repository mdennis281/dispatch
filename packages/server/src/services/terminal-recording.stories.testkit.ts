/**
 * Test-only: what happens in each recording of `terminal-recording.test.ts`, for
 * shells on this machine. `terminal-recording.backend-stories.testkit.ts` has the
 * ones on a plugin's.
 *
 * A story goes one step at a time, and each step settles before the next. Two
 * calls that must overlap are therefore written as a call whose answer is held
 * back (`HOLD`, or a shell that has not finished) and then the other one.
 */
import { HOLD, T0, type Rig, type Story } from "./terminal-recording.testkit.js";

const DAY = 24 * 60 * 60_000;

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
      await r.err("CMTERMSENTINEL_id3|std");
      await r.err("err\n");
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
    "limits that nobody set": async (r) => {
      leaveRows(r);
      r.rows.records.set("c1::week", { ...r.rows.records.get("c1::old")!, id: "c1::week", name: "week", lastActivityAt: T0 - 7 * DAY + 1000 });
      r.open();
      for (let i = 1; i <= 9; i++) await r.call("create", "c1", `shell ${i}`, "/work");
      await r.out(`${Array.from({ length: 501 }, (_, i) => `line ${i}`).join("\n")}\n`);
      await r.call("scrollback", "c1::shell 8");
      await r.call("sweep");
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
    "asked where it is before and after it opens": async (r) => {
      r.open();
      await r.call("whereIs", { chatId: "c1", name: "main" });
      await r.run("first");
      await r.done(0);
      await r.call("whereIs", { chatId: "c1", name: " main " });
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
    "what it runs is stopped": async (r) => {
      r.open({ pids: true });
      await r.run("serve", { background: true });
      await r.call("stopping", [{ chatId: "c1", terminal: "main", pid: 4_242 }]);
      await r.done(1);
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
      await r.call("onRun", r.listener("runs"));
      const stopRuns = r.undo;
      await r.call("onBackgroundEnd", r.listener("endings"));
      const stopEndings = r.undo;
      await r.run("bake", { background: true });
      await r.done(0);
      await r.step("runs stops listening", () => stopRuns());
      await r.run("bake", { background: true });
      await r.done(0);
      await r.step("endings stops listening", () => stopEndings());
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
};
