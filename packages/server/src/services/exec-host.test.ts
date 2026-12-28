/**
 * Process starts handed to the helper (exec-host.ts): that they really leave this
 * thread, that a caller cannot tell the difference, and that nothing hangs or
 * lies when the helper goes away. These drive the real helper and real processes;
 * the queueing in front of it is exec-binary.test.ts.
 */
import cp, { fork, type ChildProcess } from "node:child_process";
import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { execa, type Options } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureLogs } from "../log.js";
import { removeTemp } from "../temp.testkit.js";
import { execBinary, execStats, resetExecStats, resetSpawnGate } from "./exec-binary.js";
import { execHostPid, hostedRequest, startExecHost, stopExecHost } from "./exec-host.js";

const HELPER = fileURLToPath(new URL("./exec-host.mjs", import.meta.url));
const SLOW_HELPER = fileURLToPath(new URL("./fixtures/slow-exec-host.mjs", import.meta.url));
const node = process.execPath;
const HANG = ["-e", "setTimeout(() => {}, 60000)"];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number, withinMs = 15_000): Promise<boolean> {
  for (const until = Date.now() + withinMs; Date.now() < until; await sleep(50)) if (!alive(pid)) return true;
  return false;
}

/** The longest this thread went without a turn while `work` ran. */
async function longestPause(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let worst = 0;
  const tick = (): void => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  };
  const timer = setInterval(tick, 5);
  await work();
  tick();
  clearInterval(timer);
  return worst;
}

beforeEach(() => {
  resetSpawnGate();
  resetExecStats();
});
afterEach(() => {
  stopExecHost();
  resetSpawnGate();
  resetExecStats();
});

describe("a start in the helper", () => {
  it("(control) the same slow start on this thread stops it", async () => {
    const real = cp.spawn;
    cp.spawn = ((...args: Parameters<typeof real>) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
      return real(...args);
    }) as typeof real;
    syncBuiltinESMExports();
    try {
      expect(await longestPause(() => execBinary(node, ["-e", ""]))).toBeGreaterThanOrEqual(790);
      expect(execStats()[0]).toMatchObject({ count: 1, onLoop: 1 });
    } finally {
      cp.spawn = real;
      syncBuiltinESMExports();
    }
  });

  it("leaves this thread running through a start that takes 800 ms", async () => {
    startExecHost({ entry: SLOW_HELPER });
    await execBinary(node, ["-e", ""]);
    resetExecStats();
    const pause = await longestPause(() => execBinary(node, ["-e", ""]));
    const [stat] = execStats();
    expect(stat!.maxStartMs).toBeGreaterThanOrEqual(790);
    expect(stat).toMatchObject({ count: 1, onLoop: 0 });
    expect(stat!.syncMs).toBeLessThan(400);
    expect(pause).toBeLessThan(400);
  });

  it("gives back what execa gives, for every way a run can end", async () => {
    startExecHost();
    const script = (s: string): string[] => ["-e", s];
    const cases: Array<[string, string[], Options]> = [
      [node, script("console.log('out'); console.error('err')"), {}],
      [node, script("console.log('kept')"), { stripFinalNewline: false }],
      [node, script("process.stdout.write(Buffer.from([0, 255, 10]))"), { encoding: "buffer", stripFinalNewline: false }],
      [node, script("process.stdin.pipe(process.stdout)"), { input: "typed in" }],
      [node, script("console.log(process.env.HOSTED_TEST)"), { env: { HOSTED_TEST: "set" } }],
      [node, script("console.log(process.cwd())"), { cwd: tmpdir() }],
      [node, script("console.log('half'); console.error('why'); process.exit(3)"), { reject: false }],
      [node, script("console.error('why'); process.exit(3)"), {}],
      ["dispatch-no-such-program", [], { reject: false }],
      ["dispatch-no-such-program", [], {}],
    ];
    const read = async (run: PromiseLike<unknown>): Promise<unknown> => {
      const [how, r] = await run.then((v) => ["resolved", v] as const, (e: unknown) => ["rejected", e] as const);
      const o = r as Record<string, unknown>;
      return {
        how,
        isError: o instanceof Error,
        ...Object.fromEntries(
          ["exitCode", "failed", "timedOut", "isCanceled", "signal", "code", "command", "message", "shortMessage"].map((k) => [k, o[k]]),
        ),
        stdout: typeof o.stdout === "object" ? [...(o.stdout as Uint8Array)] : o.stdout,
        stderr: typeof o.stderr === "object" ? [...(o.stderr as Uint8Array)] : o.stderr,
      };
    };
    for (const [file, args, options] of cases) {
      expect(await read(execBinary(file, args, options))).toEqual(await read(execa(file, args, options)));
    }
    expect(execStats().reduce((n, s) => n + s.onLoop, 0)).toBe(0);
  });

  it("runs in this process's directory and environment as they are now, not as they were at boot", async () => {
    startExecHost();
    await execBinary(node, ["-e", ""]);
    process.env.HOSTED_LATER = "yes";
    try {
      const r = await execBinary(node, ["-p", "process.env.HOSTED_LATER + '|' + process.cwd()"]);
      expect(r.stdout).toBe(`yes|${process.cwd()}`);
    } finally {
      delete process.env.HOSTED_LATER;
    }
  });

  it("reads a relative or empty cwd against this process's directory, not the helper's", async () => {
    startExecHost();
    for (const cwd of ["", ".", "src"]) {
      const r = await execBinary(node, ["-p", "process.cwd()"], { cwd });
      expect(r.stdout).toBe(resolve(cwd));
    }
  });

  it("ends the whole tree at the deadline, a child holding the output open included", async () => {
    startExecHost();
    const dir = await mkdtemp(join(tmpdir(), "exec-host-"));
    const pids = join(dir, "pids");
    const script =
      `const c = require("child_process").spawn(process.execPath, ${JSON.stringify(HANG)}, { stdio: "inherit" });` +
      `require("fs").writeFileSync(${JSON.stringify(pids)}, process.pid + " " + c.pid); setTimeout(() => {}, 60000)`;
    const r = await execBinary(node, ["-e", script], { timeout: 2_000, reject: false });
    expect(r).toMatchObject({ timedOut: true, failed: true });
    expect(r.exitCode).toBeUndefined();
    for (const pid of (await readFile(pids, "utf8")).split(" ")) expect(await gone(Number(pid))).toBe(true);
    await removeTemp(dir);
  });

  it("cancels: a running command is ended, and one already canceled never starts", async () => {
    startExecHost();
    const stop = new AbortController();
    const run = execBinary(node, HANG, { cancelSignal: stop.signal, reject: false });
    await sleep(500);
    stop.abort();
    const r = await run;
    expect(r).toMatchObject({ isCanceled: true, failed: true });
    expect(r.exitCode).toBeUndefined();
    const dir = await mkdtemp(join(tmpdir(), "exec-host-"));
    const mark = join(dir, "ran");
    await expect(
      execBinary(node, ["-e", `require("fs").writeFileSync(${JSON.stringify(mark)}, "")`], { cancelSignal: stop.signal }),
    ).rejects.toMatchObject({ isCanceled: true });
    await expect(access(mark)).rejects.toThrow();
    await removeTemp(dir);
  });

  it("starts here what cannot be sent there", () => {
    expect(hostedRequest({ stdout: "inherit" })).toBeNull();
    expect(hostedRequest({ stdin: process.stdin })).toBeNull();
    expect(hostedRequest({ buffer: false })).toBeNull();
    expect(hostedRequest({ cwd: new URL("file:///C:/r") })).toBeNull();
    expect(hostedRequest({ buffer: true, stdout: "pipe", reject: false })).toMatchObject({ reject: false });
  });
});

describe("when the helper goes away", () => {
  it("settles what it was running as a failure with no answer, and the next command still runs", async () => {
    startExecHost();
    await execBinary(node, ["-e", ""]);
    const first = execHostPid()!;
    const logs = captureLogs({ level: "warn" });
    const quiet = execBinary(node, HANG, { reject: false });
    const loud = expect(execBinary(node, [...HANG, "loud"])).rejects.toThrow("may or may not have finished");
    await sleep(500);
    process.kill(first, "SIGKILL");
    const r = await quiet;
    await loud;
    expect(r).toMatchObject({ failed: true, stdout: "" });
    expect(r.exitCode).toBeUndefined();
    await vi.waitFor(() => {
      expect(logs.records.find((l) => l.msg === "the process helper is gone")).toMatchObject({ helperPid: first, runsLost: 2 });
    });
    logs.restore();
    // Not "could not start": that reads as safe to run again, and a push is not.
    expect(logs.records.map((l) => l.msg)).not.toContain("spawn could not start");
    expect(logs.records.find((l) => l.msg === "spawn lost, outcome unknown")).toBeDefined();

    // A second later, in a new helper.
    await sleep(1_100);
    resetExecStats();
    expect((await execBinary(node, ["-p", "2"])).stdout).toBe("2");
    expect(execStats()[0]).toMatchObject({ onLoop: 0 });
    expect(execHostPid()).not.toBe(first);
  });

  it("starts here when no helper can be had, and says so", async () => {
    const dir = await mkdtemp(join(tmpdir(), "exec-host-"));
    const broken = join(dir, "broken.mjs");
    await writeFile(broken, "throw new Error('helper is broken')");
    const logs = captureLogs({ level: "warn" });
    startExecHost({ entry: broken });
    expect((await execBinary(node, ["-p", "1"])).stdout).toBe("1");
    expect(execStats()[0]).toMatchObject({ count: 1, onLoop: 1 });
    await vi.waitFor(() => expect(logs.records).not.toEqual([]));
    logs.restore();
    expect(logs.records[0]).toMatchObject({ msg: "the process helper is gone", runsLost: 0 });
    expect(String(logs.records[0]!.stderr)).toContain("helper is broken");
    stopExecHost();
    await removeTemp(dir);
  });

  it("leaves when the server does, even with a command running", async () => {
    const helper: ChildProcess = fork(HELPER, [], { execArgv: [], serialization: "advanced" });
    const started = new Promise<number>((resolve) => {
      helper.on("message", (m: { t: string; pid?: number }) => {
        if (m.t === "started") resolve(m.pid!);
      });
    });
    helper.send({ t: "start", id: 1, file: node, args: HANG, options: { reject: false } });
    const child = await started;
    helper.disconnect();
    expect(await gone(helper.pid!)).toBe(true);
    if (alive(child)) process.kill(child, "SIGKILL");
  });
});
