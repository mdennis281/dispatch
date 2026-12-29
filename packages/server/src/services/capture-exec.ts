/**
 * Run a program and hand back what it printed and how it ended, never throwing.
 *
 * Four services each carried this, and "it never answered" had to be taught to
 * them one at a time: a child that timed out or could not start has NO exit code,
 * and `exitCode ?? 0` read that as success.
 */
import { execBinary } from "./exec-binary.js";

/** Normalized result of running a subprocess. */
export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Injectable process runner (tests mock this; prod = {@link captureExec}).
 *
 * `timeout` exists for callers that need a ceiling rather than an answer:
 * WorktreeReaper's cleanliness probe, where a `git status` inside a worktree of
 * this repo costs ~35s and a wedged one must not hold a sweep open forever. A
 * timeout surfaces as a NON-ZERO exit, never as a clean result.
 */
export type ExecFn = (
  file: string,
  args: string[],
  opts: { cwd: string; timeout?: number },
) => Promise<ExecResult>;

/** `stripFinalNewline` for one-line answers; off where the output is parsed as it came. */
export function captureExec(defaults: { stripFinalNewline: boolean; timeout?: number }): ExecFn {
  return async (file, args, opts) => {
    const timeout = opts.timeout ?? defaults.timeout;
    try {
      const r = await execBinary(file, args, {
        cwd: opts.cwd,
        ...(timeout ? { timeout } : {}),
        reject: false,
        stripFinalNewline: defaults.stripFinalNewline,
        windowsHide: true,
      });
      return {
        stdout: String(r.stdout ?? ""),
        stderr: String(r.stderr ?? ""),
        exitCode: typeof r.exitCode === "number" ? r.exitCode : r.failed ? 1 : 0,
      };
    } catch (err) {
      const e = err as {
        stdout?: unknown;
        stderr?: unknown;
        shortMessage?: unknown;
        message?: unknown;
        exitCode?: unknown;
      };
      return {
        stdout: String(e.stdout ?? ""),
        stderr: String(e.stderr ?? e.shortMessage ?? e.message ?? ""),
        exitCode: typeof e.exitCode === "number" ? e.exitCode : 1,
      };
    }
  };
}
