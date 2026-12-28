/**
 * The watchdog against real stalls: this file blocks its own main thread and
 * asks what the log would have said about it.
 */
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { captureLogs } from "./log.js";
import { drainStalls, shortStack, startLoopWatchdog, stopLoopWatchdog } from "./loop-watchdog.js";
import { rollPerfWindowForTest, startPerfMonitor, stopPerfMonitor } from "./perf.js";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function computesFor(ms: number): number {
  let n = 0;
  for (const until = performance.now() + ms; performance.now() < until; ) n += Math.sqrt(n + 1);
  return n;
}

function waitsFor(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  readFileSync(import.meta.filename);
}

afterEach(() => {
  stopLoopWatchdog();
  stopPerfMonitor();
});

/** Many short collections, the way a big heap under pressure does it. */
function collectsFor(ms: number): void {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const live = Array.from({ length: 300_000 }, (_, i) => ({ i }));
  for (const until = performance.now() + ms; performance.now() < until; ) gc();
  expect(live.length).toBe(300_000);
}

/** Watching, with the second thread up and a healthy beat behind it. */
async function watching(entry?: string): Promise<void> {
  startLoopWatchdog({ entry });
  await sleep(900);
  drainStalls();
}

describe("the loop watchdog", () => {
  it("names the function that held the thread, and says it was computing", async () => {
    await watching();
    computesFor(1_500);
    // In the same turn: the row is written by a timer, before any event could land.
    const [stall, ...rest] = drainStalls();
    expect(rest).toEqual([]);
    expect(stall!.ms).toBeGreaterThan(1_000);
    expect(stall!.stacks[0]).toMatch(/\bcomputesFor \(server\/src\/loop-watchdog\.test\.ts:\d+\)/);
    expect(stall!.cpuMs).toBeGreaterThan(500);
    expect(stall!.othersMs).toBeLessThan(500);
  });

  it("tells waiting from computing", async () => {
    await watching();
    waitsFor(1_500);
    const [stall] = drainStalls();
    expect(stall!.ms).toBeGreaterThan(1_000);
    expect(stall!.stacks.join()).toContain("waitsFor (");
    expect(stall!.cpuMs).toBeLessThan(500);
  });

  it("says when the watchdog was stuck as well: the machine, not this code", async () => {
    // The main thread gets its turn first and there was nobody to take a sample.
    await watching(fileURLToPath(new URL("./fixtures/stuck-watchdog-thread.mjs", import.meta.url)));
    waitsFor(1_000);
    const [stall] = drainStalls();
    expect(stall!.stacks).toEqual([]);
    expect(stall!.othersMs).toBeGreaterThan(stall!.ms - 100);
  });

  it("has nothing to say about a healthy thread, or once it is stopped", async () => {
    await watching();
    await sleep(700);
    expect(drainStalls()).toEqual([]);
    stopLoopWatchdog();
    computesFor(700);
    expect(drainStalls()).toEqual([]);
  });

  it("puts its answer on the stall row", async () => {
    startPerfMonitor();
    await watching();
    await rollPerfWindowForTest();
    // The histogram leaves out its first reading after a reset.
    await sleep(100);
    const logs = captureLogs({ level: "warn" });
    computesFor(1_500);
    await sleep(100);
    await rollPerfWindowForTest();
    logs.restore();
    const row = logs.records.find((r) => r.msg === "loop stall") as unknown as { stalls: Array<Record<string, unknown>> };
    expect(row.stalls).toHaveLength(1);
    expect(String((row.stalls[0]!.stacks as string[])[0])).toContain("computesFor (server/src/loop-watchdog.test.ts:");
    expect(row.stalls[0]!.at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it("counts garbage collection, on a row written the moment the thread is back", async () => {
    startPerfMonitor();
    await watching();
    const logs = captureLogs({ level: "warn" });
    setTimeout(() => collectsFor(1_300), 100);
    // Due during the stall, as the row's own timer often is. Nothing that happened in
    // the stall has been reported by then, the delay histogram's own reading included.
    await new Promise<void>((done) => {
      setTimeout(() => {
        void rollPerfWindowForTest().then(done);
      }, 200);
    });
    logs.restore();
    const row = logs.records.find((r) => r.msg === "loop stall") as unknown as { maxMs: number; stalls: Array<{ gcMs: number; ms: number }> };
    expect(row.maxMs).toBeGreaterThan(1_000);
    expect(row.stalls[0]!.gcMs).toBeGreaterThan(row.stalls[0]!.ms / 2);
  });
});

describe("shortStack", () => {
  it("drops the machine's own paths and the watchdog's question", () => {
    expect(
      shortStack(
        [
          "Error",
          "    at <anonymous>:4:12",
          "    at <anonymous>:9:3",
          "    at Object.readFileSync (node:fs:451:14)",
          "    at Store.load (file:///C:/Users/someone/app/packages/server/dist/store/index.js:12:7)",
          "    at async C:\\Users\\someone\\app\\packages\\server\\dist\\start.js:3:1",
          "    at run (/home/someone/app/node_modules/.pnpm/execa@9.6.1/node_modules/execa/lib/run.js:40:2)",
        ].join("\n"),
      ),
    ).toBe(
      "Object.readFileSync (node:fs:451) ← Store.load (server/dist/store/index.js:12) ← " +
        "(server/dist/start.js:3) ← run (execa/lib/run.js:40)",
    );
  });
});
