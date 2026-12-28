/**
 * Starting processes somewhere that is not the server's main thread.
 *
 * WHY. `child_process.spawn` calls `CreateProcess` synchronously, and on a busy
 * Windows box that is not quick. Over one 23-hour boot (2026-12-24) the server
 * spent 16,669 s inside it, 28% of the time: `git` averaged 197 ms a start, the
 * worst was 6.3 s, and 703 of the 973 minutes that had a stall match one single
 * slow start. Nothing else ran meanwhile, so a pong came late, the client dropped
 * its WebSocket, and HAProxy took the app out. The gate in exec-binary.ts can
 * space starts out. It cannot make one shorter.
 *
 * So one long-lived helper (exec-host.mjs) does the starting. Measured on that box
 * with a program the virus scanner had not seen: started from here it blocked this
 * loop for 2,916 ms, started from the helper the longest pause was 16 ms.
 *
 * WHY A PROCESS AND NOT A WORKER THREAD. A thread frees the loop just as well, and
 * breaks something else. Windows hands every inheritable handle in the PROCESS to
 * a new child, and while one thread is inside a slow start, the pipe ends meant for
 * its child are such handles. Anything the main thread starts in that window gets
 * them too, and the output pipe stays open until that one ends as well. Measured:
 * a program started from a worker had exited, and its output stayed open for
 * another 4,959 ms, the life of the child the main thread had started meanwhile.
 * Here that child is an agent that lives for hours. From a helper: 0 ms.
 *
 * WHEN THE HELPER DIES. Whatever it was running settles at once as a failure with
 * no `exitCode`, like a timed-out run and for the same reason: the command may or
 * may not have done its work, and "no" is an answer it never gave. Nothing is run
 * twice. A new helper is started for the first request a second later. While there is
 * none, starts happen on the main thread as they did before this existed; `onLoop`
 * in the stall log counts them.
 *
 * WHEN THE SERVER DIES the channel closes and the helper leaves. If it is stuck in
 * a start and cannot, Windows ends it with the server's job object.
 */
import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import type { Options } from "execa";
import { logger } from "../log.js";

const log = logger("exec");

const HELPER_ENTRY = fileURLToPath(new URL("./exec-host.mjs", import.meta.url));

/** A helper not up by now is no longer waited for. It is still used once it is. */
const UP_WAIT_MS = 20_000;
/**
 * A start that has not returned in this long never will: the slowest seen on a
 * loaded box was under a minute. One start runs at a time, so without this a
 * single wedged one would end all git and gh until the next restart.
 */
const START_LIMIT_MS = 120_000;
/** Between a helper dying and trying another, doubling while they keep dying. */
const RESPAWN_MIN_MS = 1_000;
const RESPAWN_MAX_MS = 5 * 60_000;
/** A helper that lasted this long was a working one, so the doubling starts over. */
const HEALTHY_MS = 60_000;

/** One start, made by the helper. Boxed, because `child` is a thenable. */
export interface HostedStart {
  child: Promise<unknown> & { pid?: number };
  /** How long the start took, over there. */
  startMs: number;
  /** End the whole tree. Goes through the helper: `taskkill` is a start too. */
  kill(signal: "SIGTERM" | "SIGKILL"): void;
}

/** A request the helper can take: plain data, plus how to settle it here. */
export interface HostedRequest {
  options: Record<string, unknown>;
  reject: boolean;
  cancelSignal?: AbortSignal;
}

type Reply =
  | { t: "up" }
  | { t: "started"; id: number; pid?: number; startMs: number }
  | { t: "done"; id: number; result: Record<string, unknown>; threw?: boolean };

interface Job {
  started(pid: number | undefined, startMs: number): void;
  done(result: Record<string, unknown>, threw: boolean): void;
}

interface Helper {
  proc: ChildProcess;
  bornAt: number;
  up: boolean;
  lost: boolean;
  jobs: Map<number, Job>;
  /** Settles when the helper is up, or is not going to be. */
  settled: Promise<void>;
  settle: () => void;
  stderr: string;
}

let entry: string | null = null;
let helper: Helper | null = null;
let retryAt = 0;
let backoffMs = RESPAWN_MIN_MS;
let seq = 0;

/**
 * Start handing process starts to a helper. Called once, by a server that is
 * booting (start.ts). Not on by itself: a CLI or a test that runs three gits has
 * no loop to protect, and would pay for a second node.
 */
export function startExecHost(opts: { entry?: string } = {}): void {
  entry = opts.entry ?? HELPER_ENTRY;
  retryAt = 0;
  backoffMs = RESPAWN_MIN_MS;
  launch();
}

/** Back to starting on this thread. What the helper was running settles as lost. */
export function stopExecHost(): void {
  entry = null;
  if (helper) lose(helper, "it was stopped");
}

/** The helper's pid, so the process tracker does not list it as a stray. */
export function execHostPid(): number | undefined {
  return helper?.proc.pid;
}

function launch(): void {
  if (!entry || helper || performance.now() < retryAt) return;
  let settle = (): void => {};
  const settled = new Promise<void>((r) => (settle = r));
  // `fork` hands `windowsHide` on to `spawn`; only its types leave it out.
  const options: ForkOptions & { windowsHide: boolean } = {
    // Not the server's own directory: an update swaps that out, and Windows
    // will not move a folder some process is working in.
    cwd: homedir(),
    // The server's own flags (tsx's loader, `--inspect`) are not for this one.
    execArgv: [],
    // Buffers arrive as buffers, and 40 MB of output costs this loop 5 ms, not 55.
    serialization: "advanced",
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
  };
  let proc: ChildProcess;
  try {
    proc = fork(entry, [], options);
  } catch (err) {
    log.warn("the process helper could not start; git and gh start on the main thread", { err });
    backOff();
    return;
  }
  const h: Helper = { proc, bornAt: performance.now(), up: false, lost: false, jobs: new Map(), settled, settle, stderr: "" };
  helper = h;
  proc.on("message", (m) => onReply(h, m as Reply));
  proc.on("error", (err) => lose(h, err.message));
  proc.on("exit", (code, signal) => lose(h, `it exited (${signal ?? code})`));
  // The channel can close a moment before "exit" says so, and a send into it is lost.
  proc.on("disconnect", () => lose(h, "its channel closed"));
  proc.stderr?.setEncoding("utf8").on("data", (d: string) => (h.stderr = (h.stderr + d).slice(-2_000)));
  // Never the reason the server stays up. A run in flight is: see `hold`.
  proc.unref();
  (proc.stderr as unknown as { unref?: () => void } | null)?.unref?.();
  proc.channel?.unref();
}

function backOff(): void {
  retryAt = performance.now() + backoffMs;
  backoffMs = Math.min(backoffMs * 2, RESPAWN_MAX_MS);
}

/** Shutdown awaits its last git calls with nothing else keeping the process alive. */
function hold(h: Helper): void {
  if (h.jobs.size > 0) h.proc.channel?.ref();
  else h.proc.channel?.unref();
}

function onReply(h: Helper, m: Reply): void {
  if (h.lost) return;
  if (m.t === "up") {
    h.up = true;
    h.settle();
    log.debug("process helper up", { helperPid: h.proc.pid, ms: Math.round(performance.now() - h.bornAt) });
    return;
  }
  const job = h.jobs.get(m.id);
  if (!job) return;
  if (m.t === "started") {
    job.started(m.pid, m.startMs);
    return;
  }
  h.jobs.delete(m.id);
  hold(h);
  job.done(m.result, m.threw === true);
}

/**
 * Say why, once it is known. The channel closes before the exit code and the last
 * of stderr arrive, and those two are the reason.
 */
function reportLoss(h: Helper, why: string, runsLost: number): void {
  let said = false;
  const say = (): void => {
    if (said) return;
    said = true;
    clearTimeout(timer);
    log.warn("the process helper is gone", {
      why,
      helperPid: h.proc.pid,
      runsLost,
      ...(h.proc.exitCode !== null ? { exitCode: h.proc.exitCode } : {}),
      ...(h.proc.signalCode ? { signal: h.proc.signalCode } : {}),
      ...(h.stderr ? { stderr: h.stderr.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 6).join(" | ") } : {}),
    });
  };
  const timer = setTimeout(say, 1_000);
  timer.unref();
  h.proc.once("close", say);
}

/** The helper is gone, or as good as. Every run it had settles now. */
function lose(h: Helper, why: string): void {
  if (h.lost) return;
  h.lost = true;
  if (helper === h) helper = null;
  if (performance.now() - h.bornAt >= HEALTHY_MS) backoffMs = RESPAWN_MIN_MS;
  backOff();
  if (entry) reportLoss(h, why, h.jobs.size);
  if (h.proc.connected) h.proc.disconnect();
  h.settle();
  const message = `the process helper is gone (${why}) and took this command with it; it may or may not have finished`;
  for (const job of [...h.jobs.values()]) {
    job.done({ isError: true, failed: true, lostWithHelper: true, message, shortMessage: message, stdout: "", stderr: message }, false);
  }
  h.jobs.clear();
}

/**
 * The helper, once it is up. Null means "start it yourself": no helper was asked
 * for, or there is none to be had right now.
 */
async function readyHelper(): Promise<Helper | null> {
  if (!entry) return null;
  launch();
  const h = helper;
  if (!h) return null;
  const waitMs = h.bornAt + UP_WAIT_MS - performance.now();
  if (!h.up && waitMs > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([h.settled, new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
    clearTimeout(timer);
  }
  return h.up && !h.lost && h.proc.connected ? h : null;
}

/** Options that are data, and mean the same in another process. */
const PLAIN_OPTIONS = new Set([
  "cwd", "env", "extendEnv", "encoding", "stripFinalNewline", "windowsHide", "maxBuffer", "all", "input", "reject",
]);

/**
 * `options` as something to send, or null when the call has to start here: a
 * stream or a callback cannot be sent. Unknown options count as unsendable, so a
 * new one runs on this thread until somebody adds it, rather than being dropped.
 */
export function hostedRequest(options: Options | undefined): HostedRequest | null {
  const send: Record<string, unknown> = {};
  let cancelSignal: AbortSignal | undefined;
  for (const [k, v] of Object.entries(options ?? {})) {
    if (v === undefined) continue;
    if (k === "cancelSignal" && v instanceof AbortSignal) cancelSignal = v;
    // Both are execa's defaults, spelled out by a few callers.
    else if ((k === "buffer" && v === true) || ((k === "stdout" || k === "stderr") && v === "pipe")) continue;
    else if (!PLAIN_OPTIONS.has(k)) return null;
    else if (k === "cwd" && typeof v !== "string") return null;
    else if (k === "input" && typeof v !== "string" && !(v instanceof Uint8Array)) return null;
    else send[k] = v;
  }
  const env = send.env as NodeJS.ProcessEnv | undefined;
  return {
    options: {
      ...send,
      // Both default to the process's own, and the helper's are not ours: it sits in
      // the home directory, so "." or "" would name a different repository there,
      // and its environment is a copy from when it started.
      cwd: resolve((send.cwd as string | undefined) ?? ""),
      env: send.extendEnv === false ? { ...(env ?? process.env) } : { ...process.env, ...env },
      extendEnv: false,
      // Settled here, by `HostedRequest.reject`: an Error does not survive the trip.
      reject: false,
    },
    reject: send.reject !== false,
    ...(cancelSignal ? { cancelSignal } : {}),
  };
}

/** An execa result as the caller would have got it from execa. A failure is an Error there, thrown or not. */
function revive(result: Record<string, unknown>): Record<string, unknown> {
  const { isError, cause, name, message, stack, ...fields } = result;
  const whole = { ...fields, stdio: [undefined, fields.stdout, fields.stderr] };
  if (!isError) return whole;
  const err = new Error(String(message ?? "the command failed"));
  for (const [k, v] of Object.entries({ name, stack, cause })) {
    if (v !== undefined) Object.defineProperty(err, k, { value: v, configurable: true, writable: true });
  }
  return Object.assign(err, whole) as unknown as Record<string, unknown>;
}

/**
 * A place to start `request`, or null to start it here. Split from the start so
 * the caller can tell, in the same tick as the start, that it is now happening.
 */
export async function execHost(): Promise<
  ((file: string, args: readonly string[], request: HostedRequest) => Promise<HostedStart>) | null
> {
  const h = await readyHelper();
  return h ? (file, args, request) => startOn(h, file, args, request) : null;
}

function startOn(h: Helper, file: string, args: readonly string[], request: HostedRequest): Promise<HostedStart> {
  const id = ++seq;
  const { cancelSignal } = request;
  const t0 = performance.now();
  return new Promise<HostedStart>((resolveStart) => {
    let settle!: (result: Record<string, unknown>, threw: boolean) => void;
    const child: HostedStart["child"] = new Promise<unknown>((fulfil, reject) => {
      settle = (result, threw) => {
        // Asked for and killed: whatever code the kill left is not an answer.
        const canceled = cancelSignal?.aborted === true && result.exitCode !== 0;
        const outcome = revive(canceled ? { ...result, isError: true, failed: true, isCanceled: true, exitCode: undefined } : result);
        if (threw || (request.reject && outcome instanceof Error)) reject(outcome);
        else fulfil(outcome);
      };
    });
    // It can fail in the tick that hands it over, before anyone is listening.
    child.catch(() => {});
    const kill: HostedStart["kill"] = (signal) => {
      if (h.jobs.has(id) && h.proc.connected) h.proc.send({ t: "kill", id, signal }, () => {});
    };
    // The one way to stop it. Killing the process alone would leave the real git
    // running behind its Windows shim, with nobody left to find it by.
    const onAbort = (): void => kill("SIGTERM");
    const stuck = setTimeout(() => {
      lose(h, `a start did not return in ${START_LIMIT_MS / 1000}s`);
      h.proc.kill();
    }, START_LIMIT_MS);
    stuck.unref();
    let begun = false;
    const started = (pid: number | undefined, startMs: number): void => {
      if (begun) return;
      begun = true;
      clearTimeout(stuck);
      child.pid = pid;
      resolveStart({ child, startMs, kill });
    };
    h.jobs.set(id, {
      started,
      done: (result, threw) => {
        cancelSignal?.removeEventListener("abort", onAbort);
        // Never started, or the helper went first: the caller still gets one answer.
        started(undefined, performance.now() - t0);
        settle(result, threw);
      },
    });
    hold(h);
    if (cancelSignal?.aborted) {
      h.jobs.get(id)!.done({ message: "the command was canceled before it started", stdout: "", stderr: "" }, false);
      h.jobs.delete(id);
      hold(h);
      return;
    }
    cancelSignal?.addEventListener("abort", onAbort, { once: true });
    // A channel that closes under this send also raises "disconnect", which settles it.
    h.proc.send({ t: "start", id, file, args: [...args], options: request.options }, () => {});
  });
}
