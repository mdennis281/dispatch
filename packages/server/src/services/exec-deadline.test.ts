import { afterEach, describe, expect, it, vi } from "vitest";
import { execBinary, resetSpawnGate, setSpawnImplForTest } from "./exec-binary.js";
import { withDeadline } from "./exec-deadline.js";
import { GH_READ_TIMEOUT_MS, GH_SLOW_TIMEOUT_MS, GIT_PUSH_TIMEOUT_MS, ghExec, ghTimeoutFor } from "./gh-exec.js";

afterEach(() => {
  setSpawnImplForTest(null);
  resetSpawnGate();
});

type Outcome = Record<string, unknown>;
/** A child with a pid that settles only when told to. */
function child(): Promise<Outcome> & { pid: number; end: (r: Outcome) => void; fail: (e: Error) => void } {
  let end!: (r: Outcome) => void;
  let fail!: (e: Error) => void;
  const p = new Promise<Outcome>((res, rej) => ([end, fail] = [res, rej]));
  return Object.assign(p, { pid: 4242, end, fail });
}
const base = { timeoutMs: 20, graceMs: 20, reject: false, label: "gh pr view" };

describe("withDeadline", () => {
  it("is invisible to a child that finishes in time", async () => {
    const kills: unknown[] = [];
    const ok = child();
    ok.end({ exitCode: 0, stdout: "hi" });
    expect(await withDeadline(ok, { ...base, killTree: (...a) => kills.push(a) })).toEqual({ exitCode: 0, stdout: "hi" });
    const bad = child();
    bad.fail(new Error("exit 1"));
    await expect(withDeadline(bad, { ...base, killTree: (...a) => kills.push(a) })).rejects.toThrow("exit 1");
    await new Promise((r) => setTimeout(r, 40));
    expect(kills).toEqual([]);
  });

  it("frees the caller even when the kill achieves nothing", async () => {
    const kills: unknown[] = [];
    const r = await withDeadline(child(), { ...base, killTree: (...a) => kills.push(a) });
    expect(r).toMatchObject({ timedOut: true, failed: true, stdout: "" });
    expect(kills).toEqual([[4242, "SIGTERM"], [4242, "SIGKILL"]]);
    await expect(withDeadline(child(), { ...base, reject: true, killTree: () => {} })).rejects.toMatchObject({
      message: "gh pr view timed out after 20ms",
      timedOut: true,
    });
  });

  it("does not pass a killed child's exit 1 off as an answer of no", async () => {
    const c = child();
    const r = await withDeadline(c, { ...base, killTree: () => c.end({ exitCode: 1, failed: true, stdout: "half" }) });
    expect(r).toMatchObject({ timedOut: true, stdout: "half" });
    expect(r.exitCode).toBeUndefined();
  });

  it("keeps an answer that lands as the deadline fires", async () => {
    const c = child();
    const r = await withDeadline(c, { ...base, killTree: () => c.end({ exitCode: 0, stdout: "done" }) });
    expect(r).toEqual({ exitCode: 0, stdout: "done" });
  });
});

describe("execBinary with a timeout", () => {
  it("gets out from under a grandchild that holds the output pipe open", async () => {
    // The git-shim shape: the process we spawned hands its stdout to a child of
    // its own. execa's timeout killed only the first and waited out the second.
    const grandchild = "setTimeout(() => {}, 30000)";
    const script =
      `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], ` +
      `{ stdio: "inherit" }); setTimeout(() => {}, 30000)`;
    const t0 = Date.now();
    const r = await execBinary("node", ["-e", script], { timeout: 1_000, reject: false });
    expect(r).toMatchObject({ timedOut: true, failed: true });
    expect(Date.now() - t0).toBeLessThan(20_000);
  });

  it("enforces it here rather than handing it to execa, and passes the rest through", async () => {
    const seen: unknown[] = [];
    setSpawnImplForTest(async (_f, _a, options) => {
      seen.push(options);
      return { exitCode: 0, stdout: "" };
    });
    await execBinary("git", ["status"], { cwd: "C:/r", timeout: 5_000, reject: false });
    await execBinary("git", ["status"], { cwd: "C:/r", reject: false });
    expect(seen).toEqual([{ cwd: "C:/r", reject: false }, { cwd: "C:/r", reject: false }]);
  });
});

describe("ghExec", () => {
  it("gives every call a deadline, sized to what it does", () => {
    expect(ghTimeoutFor("gh", ["pr", "view", "1"])).toBe(GH_READ_TIMEOUT_MS);
    expect(ghTimeoutFor("gh", ["api", "graphql", "-f", "query=query { a }"])).toBe(GH_READ_TIMEOUT_MS);
    expect(ghTimeoutFor("git", ["rev-parse", "HEAD"])).toBe(GH_READ_TIMEOUT_MS);
    expect(ghTimeoutFor("gh", ["pr", "merge", "1"])).toBe(GH_SLOW_TIMEOUT_MS);
    expect(ghTimeoutFor("gh", ["api", "graphql", "-f", "query=mutation { a }"])).toBe(GH_SLOW_TIMEOUT_MS);
    expect(ghTimeoutFor("gh", ["api", "repos/o/r/actions/jobs/1/logs"])).toBe(GH_SLOW_TIMEOUT_MS);
    // A pre-push hook may be a whole test suite.
    expect(ghTimeoutFor("git", ["push", "--set-upstream", "origin", "b"])).toBe(GIT_PUSH_TIMEOUT_MS);
  });

  it("puts no deadline on a project's own ship command, however it is spelled", async () => {
    // `GitHubService.ship` runs `pnpm ship` through here: build, test, push. Two
    // minutes in, a deadline would have killed it partway, maybe mid-push.
    expect(ghTimeoutFor("pnpm", ["ship"])).toBeUndefined();
    const c = child();
    setSpawnImplForTest(() => c);
    vi.useFakeTimers();
    try {
      const run = ghExec("git", ["ship"], { reject: false, timeout: 0 });
      let settled = false;
      void run.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(settled).toBe(false);
      c.end({ exitCode: 0, stdout: "shipped" });
      expect((await run).stdout).toBe("shipped");
    } finally {
      vi.useRealTimers();
    }
  });

  it("still runs the command", async () => {
    setSpawnImplForTest(async (f, a) => ({ exitCode: 0, stdout: `${f} ${a.join(" ")}` }));
    expect((await ghExec("gh", ["pr", "list"], { reject: false })).stdout).toBe("gh pr list");
  });
});
