/**
 * The thread that looks at the main thread while the main thread is stuck.
 * loop-watchdog.ts starts it and says what for.
 *
 * It asks for the stack with `Runtime.evaluate`, which V8 runs on top of whatever
 * JavaScript is executing, and not with the debugger's pause: a pause needs a
 * resume, and a watchdog that died between the two would have stopped the server
 * for good.
 *
 * Plain `.mjs`, run by path from `src/` and `dist/` alike, so it needs no loader.
 */
import { Session } from "node:inspector";
import { performance } from "node:perf_hooks";
import { workerData } from "node:worker_threads";

const { beats, everyMs, lateMs, againMs, maxSamples, port } = workerData;
/** [0] the main thread's last beat. [1] this thread's last look. [2] its longest gap since that beat. */
const shared = new Float64Array(beats);

// `prepareStackTrace` is put aside because tsx's reads source maps, on the thread
// that is already late.
const STACK = `(() => {
  const { stackTraceLimit, prepareStackTrace } = Error;
  try {
    Error.stackTraceLimit = 14;
    Error.prepareStackTrace = undefined;
    return new Error().stack;
  } finally {
    Error.stackTraceLimit = stackTraceLimit;
    Error.prepareStackTrace = prepareStackTrace;
  }
})()`;

const now = () => performance.timeOrigin + performance.now();

/** The beat being watched, and what has been asked about it. */
let watched = 0;
let samples = 0;
let nextAt = 0;
let asking = false;
shared[1] = now();

function ask(since) {
  asking = true;
  const session = new Session();
  const answered = (stack) => {
    asking = false;
    session.disconnect();
    port.postMessage({ since, stack });
  };
  try {
    session.connectToMainThread();
    session.post("Runtime.evaluate", { expression: STACK, returnByValue: true, silent: true }, (err, r) =>
      answered(err ? undefined : r?.result?.value));
  } catch {
    answered(undefined);
  }
}

function look() {
  const at = now();
  const since = shared[0];
  if (since !== watched) {
    watched = since;
    samples = 0;
    nextAt = since + everyMs + lateMs;
    shared[2] = 0;
  }
  // Read by the main thread, and not sent to it: after a machine has slept, the main
  // thread may be back first, and then this one never learns there was a stall.
  shared[2] = Math.max(shared[2], at - shared[1] - everyMs);
  shared[1] = at;
  if (since > 0 && at >= nextAt && samples < maxSamples && !asking) {
    samples += 1;
    nextAt = at + againMs;
    ask(since);
  }
}

setInterval(look, everyMs);
