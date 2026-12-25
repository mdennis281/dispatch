/**
 * Test-only: the stories of `terminal-recording.test.ts` in which a chat's shells
 * run on a plugin's machine. How a story is written: `terminal-recording.stories.testkit.ts`.
 */
import type { TerminalBackendResolution } from "./terminal.js";
import { HOLD, type Rig, type RigOptions, type Story } from "./terminal-recording.testkit.js";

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

export const BACKEND_STORIES: Record<string, Record<string, Story>> = {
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
      r.open({ backends: 1, envFor: (chatId, projectId) => ({ SSH_AUTH_SOCK: `/tmp/${chatId}-${projectId}` }) });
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
      onBox(r, {}, { note: "never said" }, { envFor: (chatId, projectId) => ({ SSH_AUTH_SOCK: `/tmp/${chatId}-${projectId}` }) });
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
      // It also asks for less time than a hook gets at least.
      onBox(r, { before: { refuse: " the tree is dirty ", notices: ["looked at 2 files"] }, after: undefined, runHookTimeoutMs: 1 });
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
