/**
 * The process runner behind the GitHub, CI and issue services, with a deadline
 * on every call.
 *
 * All three used to carry their own copy of this with no timeout. A `gh` stuck
 * on a dead connection then never returned: the PR lock it was called under
 * stayed held, so that PR was never polled again until a restart, a new sweep
 * piled up behind it every 90 s, and shutdown waited on it until the grace timer
 * fired.
 */
import { execBinary, isCoalescibleRead } from "./exec-binary.js";
import type { ExecaLike } from "./github.js";

/**
 * A read that takes longer is treated as hung. Not lower: healthy `gh repo view`
 * and `gh run list` calls took 41 s and 42 s on a loaded box (server.log,
 * 2026-12-24).
 */
export const GH_READ_TIMEOUT_MS = 60_000;
/** Writes, and job logs, which run to tens of MB. Killing a write leaves its outcome unknown. */
export const GH_SLOW_TIMEOUT_MS = 120_000;
/** A push runs the repo's pre-push hook, and that may be its whole test suite. */
export const GIT_PUSH_TIMEOUT_MS = 10 * 60_000;

/** The deadline for one call, or undefined for a program this file knows nothing about. */
export function ghTimeoutFor(file: string, args: readonly string[]): number | undefined {
  if (file !== "gh" && file !== "git") return undefined;
  if (file === "git" && args.includes("push")) return GIT_PUSH_TIMEOUT_MS;
  if (args.some((a) => a.endsWith("/logs"))) return GH_SLOW_TIMEOUT_MS;
  return isCoalescibleRead(file, args) ? GH_READ_TIMEOUT_MS : GH_SLOW_TIMEOUT_MS;
}

/**
 * An explicit `timeout` wins, and 0 means none. That is what a project's own ship
 * command passes: `pnpm ship` may build, test and push, and killing it partway
 * could leave a push half done.
 */
export const ghExec: ExecaLike = (file, args = [], options) =>
  execBinary(file, args as string[], {
    cwd: options?.cwd,
    reject: options?.reject,
    env: options?.env,
    timeout: options?.timeout ?? ghTimeoutFor(file, args),
  }) as unknown as ReturnType<ExecaLike>;
