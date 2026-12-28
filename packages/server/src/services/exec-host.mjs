/**
 * The process that starts `git`, `gh` and friends for the server, so that a slow
 * start holds THIS loop and not the one every chat and request is on. What it
 * replaces, and why it is a process and not a worker thread, is in exec-host.ts,
 * which is the only thing that talks to it.
 *
 * Plain `.mjs`, run by path from `src/` and `dist/` alike (scripts/copy-mjs-assets.mjs),
 * so it needs no loader in dev.
 *
 * In:  { t: "start", id, file, args, options } | { t: "kill", id, signal }
 * Out: { t: "up" } | { t: "started", id, pid, startMs } | { t: "done", id, result, threw? }
 */
import { execa } from "execa";
import treeKill from "tree-kill";

/** What callers read off an execa result or error. The rest is methods, or a second copy of the output. */
const FIELDS = [
  "command", "escapedCommand", "cwd", "exitCode", "signal", "signalDescription", "stdout", "stderr", "all",
  "failed", "timedOut", "isCanceled", "isTerminated", "isMaxBuffer", "durationMs",
  // On a failure, which execa hands back as an Error: these do not survive the trip as one.
  "name", "message", "shortMessage", "originalMessage", "code", "stack",
];

function plain(outcome) {
  const o = outcome && typeof outcome === "object" ? outcome : { message: String(outcome), failed: true };
  const out = {};
  for (const k of FIELDS) if (o[k] !== undefined) out[k] = o[k];
  if (o instanceof Error) out.isError = true;
  if (o.cause instanceof Error) out.cause = { name: o.cause.name, message: o.cause.message, code: o.cause.code };
  return out;
}

/** Running children by request id. A kill names the request, never a pid: by the time it is read the pid may be somebody else's. */
const running = new Map();

function send(message) {
  // The server can go between any two lines here; "disconnect" below ends us.
  if (process.connected) process.send(message, () => {});
}

function start({ id, file, args, options }) {
  const t0 = performance.now();
  const done = (outcome, threw) => {
    running.delete(id);
    send({ t: "done", id, result: plain(outcome), ...(threw ? { threw } : {}) });
  };
  let child;
  try {
    child = execa(file, args, options);
  } catch (err) {
    done(err, true);
    return;
  }
  running.set(id, child);
  send({ t: "started", id, pid: child.pid, startMs: performance.now() - t0 });
  child.then((r) => done(r, false), (err) => done(err, false));
}

process.on("message", (m) => {
  if (m.t === "start") start(m);
  else if (m.t === "kill") {
    const pid = running.get(m.id)?.pid;
    if (pid !== undefined) treeKill(pid, m.signal, () => {});
  }
});

// Ctrl-C in a terminal reaches the whole group, and the server still has git to
// run while it shuts down. The channel closing is the one signal to leave.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {});
process.on("disconnect", () => process.exit(0));

send({ t: "up" });
