import { afterEach, describe, expect, it } from "vitest";
import { captureExec } from "./capture-exec.js";
import { resetSpawnGate, setSpawnImplForTest } from "./exec-binary.js";

afterEach(() => {
  setSpawnImplForTest(null);
  resetSpawnGate();
});

const answering = (outcome: Record<string, unknown>, seen: Array<Record<string, unknown>> = []) =>
  setSpawnImplForTest(async (_file, _args, options) => {
    seen.push(options as Record<string, unknown>);
    return outcome;
  });

describe("captureExec", () => {
  it("hands back what the program said", async () => {
    answering({ stdout: "out", stderr: "err", exitCode: 3, failed: true });
    expect(await captureExec({ stripFinalNewline: false })("git", ["x"], { cwd: "." })).toEqual({ stdout: "out", stderr: "err", exitCode: 3 });
  });

  it("does not call a program that never answered a success", async () => {
    answering({ stdout: "", failed: true, timedOut: true });
    expect((await captureExec({ stripFinalNewline: true })("git", ["x"], { cwd: "." })).exitCode).toBe(1);
  });

  it("turns a throw into a failure with the reason in stderr", async () => {
    setSpawnImplForTest(async () => {
      throw new Error("no such program");
    });
    const r = await captureExec({ stripFinalNewline: true })("git", ["x"], { cwd: "." });
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("no such program");
  });

  it("strips the last newline only where that was asked for", async () => {
    const seen: Array<Record<string, unknown>> = [];
    answering({ stdout: "", exitCode: 0 }, seen);
    await captureExec({ stripFinalNewline: true })("git", ["x"], { cwd: "." });
    await captureExec({ stripFinalNewline: false })("git", ["x"], { cwd: "." });
    expect(seen.map((o) => o.stripFinalNewline)).toEqual([true, false]);
  });
});
