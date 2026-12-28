/**
 * What the main thread was doing while it did nothing else.
 *
 * WHY. `perf.ts` says that the loop stalled and which process starts were on it.
 * For 270 of the 973 stalled minutes of the 2026-12-24 boot no start was slow
 * enough to be the reason, and on the quiet days after it 32 of 34 had none. The
 * log could say the server froze for two seconds and nothing about why.
 *
 * HOW. The main thread writes the time into shared memory a few times a second.
 * Another thread (loop-watchdog-thread.mjs) reads it, and when it is late asks V8
 * for the main thread's stack: answered in about 1 ms, on top of whatever is
 * running. A thread stuck in native code (a slow file read, a SQLite statement)
 * answers on its way back into JavaScript, which is in the function that called it.
 *
 * What a stall row then carries, per stall:
 *   - `stacks`: where it was, innermost first. None: it was stuck below any
 *     JavaScript, or came back before it could be asked.
 *   - `cpuMs`: CPU the main thread used. Near `ms` it was computing. Near zero it
 *     was waiting: for the disk, or for the machine to give it a turn.
 *   - `gcMs`: how much of it was garbage collection.
 *   - `othersMs`: how long the watchdog thread was stuck too. Near `ms`, nothing
 *     in this process is the reason: the machine was asleep or out of breath.
 *
 * COST. Healthy, one timer and one store every 250 ms, and as much on the other
 * thread. Nothing is asked of the main thread unless it is already 400 ms late.
 */
import { performance, PerformanceObserver } from "node:perf_hooks";
import { receiveMessageOnPort, MessageChannel, Worker, type MessagePort } from "node:worker_threads";
import { logger } from "./log.js";

const log = logger("perf");

const BEAT_MS = 250;
/**
 * Late enough to look. Well under the 1,000 ms that makes a row (perf.ts), so a
 * stall of just over that is still going on when it is asked about.
 */
const LATE_MS = 400;
/** A long stall can be several things in a row, so it is asked again. */
const AGAIN_MS = 1_000;
const MAX_SAMPLES = 8;
/** Kept between two rows. A bad minute has a handful; the longest say the most. */
const MAX_STALLS = 50;

export interface LoopStall {
  /** When the thread was last seen running, ms epoch. */
  at: number;
  ms: number;
  cpuMs?: number;
  gcMs: number;
  othersMs: number;
  /** Distinct places it was seen in, oldest first. */
  stacks: string[];
}

interface Sample {
  since: number;
  askedAt: number;
  answeredAt: number;
  ownGapMs: number;
  stack?: string;
}

interface Watch {
  stop(): void;
  drain(): LoopStall[];
}

let watch: Watch | null = null;

const now = (): number => performance.timeOrigin + performance.now();

/** CPU used by this thread alone, ms. Missing before Node 23.9. */
function threadCpu(): number | undefined {
  const read = (process as { threadCpuUsage?: () => { user: number; system: number } }).threadCpuUsage;
  if (!read) return undefined;
  const { user, system } = read.call(process);
  return (user + system) / 1_000;
}

/**
 * `readFileSync (node:fs:451) ← load (server/dist/store/x.js:12)`: what a person
 * needs of a stack, in one line. The machine's own path to the app is dropped.
 */
export function shortStack(stack: string): string {
  return stack
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("at ") && !/^at <anonymous>:\d+:\d+$/.test(l))
    .slice(0, 9)
    .map((l) =>
      l
        .slice(3)
        .replace(/file:\/\/\/?/, "")
        .replace(/\(?([^()]*?[\\/])?(?:node_modules[\\/](?!\.pnpm)|packages[\\/])([^()]+?)\)?$/, (_m, _dir, rest: string) => `(${rest.replaceAll("\\", "/")})`)
        .replace(/:(\d+):\d+(\)?)$/, ":$1$2"),
    )
    .join(" ← ");
}

/** Start watching. Once, by a server that is booting (start.ts): a test has no use for a second thread. */
export function startLoopWatchdog(): void {
  if (watch) return;
  const beats = new SharedArrayBuffer(8);
  const beat = new Float64Array(beats);
  const stalls: LoopStall[] = [];
  const samples: Sample[] = [];
  const gcs: Array<{ at: number; ms: number }> = [];

  let last = now();
  let lastCpu = threadCpu();
  beat[0] = last;
  const tick = (): void => {
    const at = now();
    const cpu = threadCpu();
    if (at - last - BEAT_MS >= LATE_MS) {
      stalls.push({
        at: last,
        ms: Math.round(at - last - BEAT_MS),
        ...(cpu !== undefined && lastCpu !== undefined ? { cpuMs: Math.round(cpu - lastCpu) } : {}),
        gcMs: 0,
        othersMs: 0,
        stacks: [],
      });
      if (stalls.length > MAX_STALLS) stalls.splice(stalls.indexOf(stalls.reduce((a, b) => (b.ms < a.ms ? b : a))), 1);
    }
    last = at;
    lastCpu = cpu;
    beat[0] = at;
  };
  const timer = setInterval(tick, BEAT_MS);
  timer.unref();

  const gc = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) if (e.duration >= 50) gcs.push({ at: performance.timeOrigin + e.startTime, ms: e.duration });
    if (gcs.length > 500) gcs.splice(0, gcs.length - 500);
  });
  gc.observe({ entryTypes: ["gc"] });

  const { port1, port2 } = new MessageChannel() as { port1: MessagePort; port2: MessagePort };
  let thread: Worker | null = null;
  try {
    thread = new Worker(new URL("./loop-watchdog-thread.mjs", import.meta.url), {
      workerData: { beats, everyMs: BEAT_MS, lateMs: LATE_MS, againMs: AGAIN_MS, maxSamples: MAX_SAMPLES, port: port2 },
      transferList: [port2],
      // tsx's loader is not for this one, and a second heap this small is plenty.
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 32 },
    });
    // The rows go on without stacks, as they did before there was a watchdog.
    thread.on("error", (err) => log.warn("the loop watchdog died; stalls will not say what caused them", { err }));
    thread.unref();
  } catch (err) {
    log.warn("the loop watchdog could not start; stalls will not say what caused them", { err });
  }
  port1.unref();

  watch = {
    stop() {
      clearInterval(timer);
      gc.disconnect();
      port1.close();
      void thread?.terminate();
    },
    /**
     * Read out synchronously, message port included. The row is written by a timer
     * that is often the first thing to run after a stall, before any event the
     * watchdog sent could have been delivered.
     */
    drain() {
      tick();
      for (let m = receiveMessageOnPort(port1); m; m = receiveMessageOnPort(port1)) samples.push(m.message as Sample);
      const out = stalls.splice(0).map((s) => {
        const mine = samples.filter((x) => x.since === s.at);
        const stacks = mine.flatMap((x) => (x.stack ? [shortStack(x.stack)] : [])).filter(Boolean);
        const end = s.at + BEAT_MS + s.ms;
        return {
          ...s,
          gcMs: Math.round(gcs.filter((g) => g.at >= s.at && g.at < end).reduce((n, g) => n + g.ms, 0)),
          othersMs: Math.round(Math.max(0, ...mine.map((x) => x.ownGapMs))),
          stacks: [...new Set(stacks)],
        };
      });
      samples.length = 0;
      gcs.length = 0;
      return out.sort((a, b) => b.ms - a.ms);
    },
  };
}

export function stopLoopWatchdog(): void {
  watch?.stop();
  watch = null;
}

/** Every stall since the last call, longest first. Empty while nothing is watching. */
export function drainStalls(): LoopStall[] {
  return watch?.drain() ?? [];
}
